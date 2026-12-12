import React, { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react';
import mqtt, { MqttClient, IClientOptions } from 'mqtt';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';
import { logError, logDebug, logWarn, logInfo } from '@/lib/errorLogger';
import { MQTT_TOPICS, ALL_MQTT_TOPICS, TOPIC_TO_SECTION, setTopicsFromDb } from '@/config/buaBicchiyaSensors';

export interface MqttConfig {
  id?: string;
  brokerUrl: string;
  username?: string;
  password?: string;
  clientId?: string;
  autoConnect: boolean;
  topics: Record<string, string>;
}

export interface MqttMessage {
  topic: string;
  payload: Record<string, string | number | null>;
  timestamp: Date;
  section: 'oht' | 'intake' | 'wtp' | 'unknown';
  subsection?: string;
  rawPayload?: string;
}

/**
 * Pure parser for incoming MQTT JSON payloads across all supported RTU/broker formats:
 * - `{ TAG, VALUE }` single-tag packets
 * - `{ equipment_data: ... }` cellular OHT packets
 * - `{ params: { r_data: [{ name, value, err }] } }` new WTP RTU packets
 * - Flat `{ key: value }` / `{ key: { value } }` objects
 * - Top-level `[{ name, value }]` arrays
 */
export const parseMqttPayload = (payload: string): Record<string, string | number | null>[] => {
  const results: Record<string, string | number | null>[] = [];
  try {
    const parsed = JSON.parse(payload);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      // Handle {TAG: "NAME", VALUE: x} shape (Bhua Bicchiya broker format)
      const keys = Object.keys(record);
      const hasTag = keys.some(k => k.toUpperCase() === 'TAG');
      const hasVal = keys.some(k => k.toUpperCase() === 'VALUE');
      if (hasTag && hasVal && keys.length <= 3) {
        const tagKey = keys.find(k => k.toUpperCase() === 'TAG')!;
        const valKey = keys.find(k => k.toUpperCase() === 'VALUE')!;
        const tagName = String(record[tagKey]);
        const val = record[valKey];
        const unwrapped =
          typeof val === 'object' && val !== null && 'value' in val
            ? (val as { value: string | number | null }).value
            : (val as string | number | null);
        results.push({ [tagName]: unwrapped });
        return results;
      }

      // Handle nested equipment_data (Bhua Bicchiya OHT RTU cellular packet format)
      let equipmentData = record.equipment_data;
      if (typeof equipmentData === 'string') {
        try { equipmentData = JSON.parse(equipmentData); } catch { /* ignore non-JSON equipment_data */ }
      }
      if (typeof equipmentData === 'object' && equipmentData !== null) {
        Object.entries(equipmentData as Record<string, unknown>).forEach(([k, v]) => {
          const raw = typeof v === 'object' && v !== null && 'value' in v ? (v as { value: unknown }).value : v;
          const num = typeof raw === 'string' ? parseFloat(raw) : raw;
          const finalVal = typeof num === 'number' && !isNaN(num) ? num : (raw as string | number | null);
          // Push original key (e.g. LT, PT, FLOW_TOTALIZER, FLOW)
          results.push({ [k]: finalVal });
          // Also push normalized alias keys for complete SCADA compatibility
          const upper = k.toUpperCase();
          if (upper === 'LT') results.push({ LEVEL: finalVal });
          if (upper === 'PT') results.push({ PT_01: finalVal });
          if (upper === 'FLOW_TOTALIZER') results.push({ TOTALIZER: finalVal });
          if (upper === 'FLOW') results.push({ FLOW_IN: finalVal });
        });
      }

      // Handle nested params.r_data array (new WTP RTU JSON packet format)
      let handledParamsRData = false;
      const paramsObj = record.params;
      if (
        typeof paramsObj === 'object' &&
        paramsObj !== null &&
        Array.isArray((paramsObj as { r_data?: unknown }).r_data)
      ) {
        handledParamsRData = true;
        const rData = (paramsObj as { r_data: unknown[] }).r_data;
        for (const item of rData) {
          if (typeof item !== 'object' || item === null) continue;
          const entry = item as { name?: unknown; value?: unknown; err?: unknown };
          if (typeof entry.name !== 'string' || !entry.name.trim()) continue;
          const errStr = entry.err !== undefined && entry.err !== null ? String(entry.err).trim() : '';
          if (errStr !== '' && errStr !== '0') {
            results.push({ [entry.name]: null });
          } else if (entry.value !== undefined) {
            results.push({ [entry.name]: entry.value as string | number | null });
          }
        }
      }

      Object.entries(record).forEach(([key, value]) => {
        if (key === 'equipment_data') return; // already extracted
        if (key === 'params' && handledParamsRData) return; // already extracted from params.r_data
        if (typeof value === 'object' && value !== null && 'value' in value) {
          results.push({ [key]: (value as { value: string | number | null }).value });
        } else {
          results.push({ [key]: value as string | number | null });
        }
      });
    } else if (Array.isArray(parsed)) {
      parsed.forEach(item => {
        if (item && typeof item === 'object' && 'name' in item && item.value !== undefined) {
          results.push({ [String(item.name)]: item.value as string | number | null });
        } else if (item && typeof item === 'object') {
          results.push(item as Record<string, string | number | null>);
        }
      });
    }
  } catch {
    const jsonRegex = /\{[^}]+\}/g;
    const matches = payload.match(jsonRegex);
    if (matches) {
      matches.forEach(match => {
        try { results.push(JSON.parse(match)); } catch { /* ignore malformed JSON fragment */ }
      });
    }
  }
  return results;
};

interface MqttContextType {
  config: MqttConfig;
  isConnected: boolean;
  isConnecting: boolean;
  lastMessage: MqttMessage | null;
  messageCount: number;
  messagesPerSecond: number;
  lastError: string | null;
  connect: () => Promise<void>;
  disconnect: () => void;
  updateConfig: (config: Partial<MqttConfig>) => Promise<void>;
  saveConfig: () => Promise<void>;
}

const getDefaultBrokerUrl = () => {
  const isSecure = typeof window !== 'undefined' && window.location.protocol === 'https:';
  return isSecure ? 'wss://broker.hivemq.com:8884/mqtt' : 'ws://broker.hivemq.com:8000/mqtt';
};

export const createTabSessionId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  }
  return Math.random().toString(16).slice(2, 10);
};

/**
 * Build a unique runtime MQTT clientId per browser tab/session while keeping the
 * configured base ID intact in settings (prevents HiveMQ kick-off collisions).
 */
export const buildRuntimeClientId = (configuredClientId?: string, tabSessionId?: string): string => {
  const baseId = (configuredClientId || '').trim() || 'bhua_bicchiya';
  const suffix = (tabSessionId || '').trim() || createTabSessionId();
  return `${baseId}-${suffix}`;
};

const defaultConfig: MqttConfig = {
  brokerUrl: getDefaultBrokerUrl(),
  autoConnect: true,
  topics: { ...MQTT_TOPICS },
};

const MqttContext = createContext<MqttContextType | undefined>(undefined);

export const MqttProvider: React.FC<{ children: ReactNode; onMessage?: (message: MqttMessage) => void }> = ({ children, onMessage }) => {
  const [config, setConfig] = useState<MqttConfig>(defaultConfig);
  const [isConnected, setIsConnected] = useState(false);
  const onMessageRef = useRef(onMessage);
  const [isConnecting, setIsConnecting] = useState(false);
  const [lastMessage, setLastMessage] = useState<MqttMessage | null>(null);
  const [messageCount, setMessageCount] = useState(0);
  const [messagesPerSecond, setMessagesPerSecond] = useState(0);
  const [lastError, setLastError] = useState<string | null>(null);
  const clientRef = useRef<MqttClient | null>(null);
  const messageCountRef = useRef(0);
  const configRef = useRef<MqttConfig>(defaultConfig);
  const isConnectedRef = useRef(false);
  const isConnectingRef = useRef(false);
  const tabSessionIdRef = useRef<string>(createTabSessionId());
  const subscribedTopicsRef = useRef<Set<string>>(new Set());
  const hasShownConnectToastRef = useRef(false);

  useEffect(() => { onMessageRef.current = onMessage; }, [onMessage]);
  useEffect(() => { configRef.current = config; }, [config]);

  useEffect(() => {
    const interval = setInterval(() => {
      setMessagesPerSecond(messageCountRef.current);
      messageCountRef.current = 0;
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  const parsePayload = useCallback((payload: string): Record<string, string | number | null>[] => {
    return parseMqttPayload(payload);
  }, []);

  const determineSectionFromTopic = useCallback((topic: string): { section: 'oht' | 'intake' | 'wtp' | 'unknown'; subsection?: string } => {
    const mapping = TOPIC_TO_SECTION[topic];
    if (mapping) return { section: mapping.section, subsection: mapping.subsection };
    if (topic.includes('OHT')) {
      if (topic.includes('OHT01') || topic.includes('OHT-1') || topic.includes('OHT1')) {
        return { section: 'oht', subsection: 'OHT-1' };
      }
      if (topic.includes('OHT02') || topic.includes('OHT-2') || topic.includes('OHT2')) {
        return { section: 'oht', subsection: 'OHT-2' };
      }
      if (topic.includes('OHT03') || topic.includes('OHT-3') || topic.includes('OHT3')) {
        return { section: 'oht', subsection: 'OHT-3' };
      }
      // Fallback matching logic based on topic tail/identifier
      if (topic.endsWith('/0000000001') && !topic.includes('OHT02') && !topic.includes('OHT03')) {
        return { section: 'oht', subsection: 'OHT-1' };
      }
      if (topic.endsWith('/0000000002') || topic.includes('0000000002')) return { section: 'oht', subsection: 'OHT-2' };
      if (topic.endsWith('/0000000003') || topic.includes('0000000003')) return { section: 'oht', subsection: 'OHT-3' };
      return { section: 'oht' };
    }
    if (topic.includes('INTAKE') || topic.includes('INT')) return { section: 'intake' };
    if (topic.includes('WTP')) return { section: 'wtp' };
    return { section: 'unknown' };
  }, []);

  const getDesiredTopics = useCallback((cfg?: MqttConfig): string[] => {
    const configured = Object.values(cfg?.topics ?? {}).filter(Boolean);
    return Array.from(new Set([...ALL_MQTT_TOPICS, ...configured].filter(Boolean)));
  }, []);

  const subscribeMissingTopics = useCallback((client: MqttClient | null, topics: string[]) => {
    if (!client || !client.connected) return;
    const missing = topics.filter(topic => topic && !subscribedTopicsRef.current.has(topic));
    if (missing.length === 0) return;

    missing.forEach(topic => subscribedTopicsRef.current.add(topic));
    client.subscribe(missing, (err) => {
      if (err) {
        missing.forEach(topic => subscribedTopicsRef.current.delete(topic));
        logError('MqttContext.subscribe', err);
      } else {
        logInfo('MQTT', `Subscribed to ${missing.length} topic(s)`);
      }
    });
  }, []);

  const connectWithConfig = useCallback(async (activeConfig: MqttConfig) => {
    if (isConnectingRef.current || isConnectedRef.current) return;
    isConnectingRef.current = true;
    setIsConnecting(true);
    setLastError(null);
    hasShownConnectToastRef.current = false;

    // Clean up any existing client before connecting to avoid duplicates/leaks
    if (clientRef.current) {
      try {
        clientRef.current.end(true);
      } catch (err) {
        logError('MqttContext.cleanupOldClient', err);
      }
      clientRef.current = null;
    }

    try {
      const options: IClientOptions = {
        clientId: buildRuntimeClientId(activeConfig.clientId, tabSessionIdRef.current),
        clean: true,
        connectTimeout: 10000,
        reconnectPeriod: 3000, // Native self-healing reconnect every 3s
        keepalive: 30, // Send ping every 30s to keep broker connection alive
      };
      if (activeConfig.username) {
        options.username = activeConfig.username;
        options.password = activeConfig.password;
      }

      const client = mqtt.connect(activeConfig.brokerUrl, options);
      clientRef.current = client;

      client.on('connect', () => {
        isConnectedRef.current = true;
        isConnectingRef.current = false;
        setIsConnected(true);
        setIsConnecting(false);
        subscribedTopicsRef.current.clear();

        if (!hasShownConnectToastRef.current) {
          hasShownConnectToastRef.current = true;
          toast.success('MQTT Connected');
        }

        subscribeMissingTopics(client, getDesiredTopics(configRef.current));
        const activeId = configRef.current.id;
        if (activeId) {
          supabase.from('mqtt_config').update({ is_connected: true, last_connected_at: new Date().toISOString() }).eq('id', activeId).then(() => {});
        }
      });

      client.on('message', (topic, payload) => {
        const payloadStr = payload.toString();
        const parsedData = parsePayload(payloadStr);
        const { section, subsection } = determineSectionFromTopic(topic);
        const combinedPayload: Record<string, string | number | null> = {};
        parsedData.forEach(data => Object.assign(combinedPayload, data));
        const message: MqttMessage = { topic, payload: combinedPayload, timestamp: new Date(), section, subsection, rawPayload: payloadStr };
        setLastMessage(message);
        setMessageCount(prev => prev + 1);
        messageCountRef.current++;
        if (onMessageRef.current) onMessageRef.current(message);
      });

      client.on('error', (err) => {
        logError('MqttContext.connection', err);
        setLastError(err.message);
        isConnectingRef.current = false;
        setIsConnecting(false);
      });

      client.on('close', () => {
        isConnectedRef.current = false;
        isConnectingRef.current = false;
        setIsConnected(false);
        setIsConnecting(false);
        subscribedTopicsRef.current.clear();
        const activeId = configRef.current.id;
        if (activeId) {
          supabase.from('mqtt_config').update({ is_connected: false }).eq('id', activeId).then(() => {});
        }
      });

      client.on('offline', () => {
        isConnectedRef.current = false;
        isConnectingRef.current = false;
        setIsConnected(false);
        setIsConnecting(false);
      });
    } catch (error) {
      isConnectingRef.current = false;
      setIsConnecting(false);
      setLastError(error instanceof Error ? error.message : 'Connection failed');
    }
  }, [parsePayload, determineSectionFromTopic, getDesiredTopics, subscribeMissingTopics]);

  const connect = useCallback(async () => {
    await connectWithConfig(configRef.current);
  }, [connectWithConfig]);

  useEffect(() => {
    let active = true;
    const loadConfig = async () => {
      try {
        const { data } = await supabase
          .from('mqtt_config')
          .select('*')
          .order('last_connected_at', { ascending: false, nullsFirst: false })
          .limit(1)
          .maybeSingle();
        if (!active) return;

        if (data) {
          let brokerUrl = data.broker_url || getDefaultBrokerUrl();
          const isSecure = typeof window !== 'undefined' && window.location.protocol === 'https:';
          if (isSecure && brokerUrl.startsWith('ws://')) {
            brokerUrl = brokerUrl.replace('ws://', 'wss://');
            if (brokerUrl.includes('broker.hivemq.com:8000')) brokerUrl = brokerUrl.replace(':8000', ':8884');
          }
          const nextTopics: Record<string, string> = {
            OHT1: data.oht_topic || '',
            OHT2: data.oht_topic_2 || '',
            OHT3: data.oht_topic_3 || '',
            INTAKE: data.intake_topic || '',
            WTP: data.wtp_topic || '',
          };
          const nextConfig: MqttConfig = {
            id: data.id,
            brokerUrl,
            username: undefined,
            password: undefined,
            clientId: data.client_id || undefined,
            autoConnect: data.auto_connect ?? true,
            topics: nextTopics,
          };

          configRef.current = nextConfig;
          setConfig(nextConfig);
          setTopicsFromDb(nextTopics);

          if (clientRef.current?.connected) {
            subscribeMissingTopics(clientRef.current, getDesiredTopics(nextConfig));
          } else if (nextConfig.autoConnect) {
            connectWithConfig(nextConfig);
          }
        } else {
          connectWithConfig(configRef.current);
        }
      } catch (error) {
        logError('MqttContext.loadConfig', error);
        if (active) connectWithConfig(configRef.current);
      }
    };
    loadConfig();
    return () => {
      active = false;
      if (clientRef.current) {
        clientRef.current.end(true);
        clientRef.current = null;
      }
      isConnectedRef.current = false;
      isConnectingRef.current = false;
    };
  }, [connectWithConfig, getDesiredTopics, subscribeMissingTopics]);

  // If config.topics updates while already connected, subscribe to any new topics immediately
  useEffect(() => {
    if (isConnected && clientRef.current?.connected) {
      subscribeMissingTopics(clientRef.current, getDesiredTopics(config));
    }
  }, [config, isConnected, getDesiredTopics, subscribeMissingTopics]);

  const disconnect = useCallback(() => {
    if (clientRef.current) {
      clientRef.current.end(true);
      clientRef.current = null;
    }
    isConnectedRef.current = false;
    isConnectingRef.current = false;
    subscribedTopicsRef.current.clear();
    hasShownConnectToastRef.current = false;
    setIsConnected(false);
    setIsConnecting(false);
    toast.info('MQTT Disconnected');
    if (config.id) supabase.from('mqtt_config').update({ is_connected: false }).eq('id', config.id).then(() => {});
  }, [config.id]);

  const updateConfig = useCallback(async (updates: Partial<MqttConfig>) => {
    setConfig(prev => {
      const next = { ...prev, ...updates };
      configRef.current = next;
      if (updates.topics) {
        setTopicsFromDb(next.topics);
      }
      return next;
    });
  }, []);

  const saveConfig = useCallback(async () => {
    try {
      setTopicsFromDb(config.topics);
      const dbConfig = {
        broker_url: config.brokerUrl,
        client_id: config.clientId || null,
        oht_topic: config.topics.OHT1 || MQTT_TOPICS.OHT1,
        oht_topic_2: config.topics.OHT2 || MQTT_TOPICS.OHT2,
        oht_topic_3: config.topics.OHT3 || MQTT_TOPICS.OHT3,
        intake_topic: config.topics.INTAKE || MQTT_TOPICS.INTAKE,
        wtp_topic: config.topics.WTP || MQTT_TOPICS.WTP,
        auto_connect: config.autoConnect,
      };
      if (config.id) {
        await supabase.from('mqtt_config').update(dbConfig).eq('id', config.id);
      } else {
        const { data } = await supabase.from('mqtt_config').insert(dbConfig).select('id').single();
        if (data) {
          setConfig(prev => {
            const next = { ...prev, id: data.id };
            configRef.current = next;
            return next;
          });
        }
      }
      toast.success('Configuration saved');
    } catch (error) {
      logError('MqttContext.saveConfig', error);
      toast.error('Failed to save configuration');
    }
  }, [config]);

  return (
    <MqttContext.Provider value={{
      config, isConnected, isConnecting, lastMessage, messageCount, messagesPerSecond,
      lastError, connect, disconnect, updateConfig, saveConfig,
    }}>
      {children}
    </MqttContext.Provider>
  );
};

export const useMqtt = (): MqttContextType => {
  const context = useContext(MqttContext);
  if (!context) throw new Error('useMqtt must be used within a MqttProvider');
  return context;
};
