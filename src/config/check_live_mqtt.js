import mqtt from 'mqtt';

const brokerUrl = 'mqtt://broker.hivemq.com:1883';
const topics = [
  'Orbit/BICHIYA/#',
  'Orbit/BuaBicchiya/#',
  'Orbit/Bichiya/#'
];

console.log(`Connecting to ${brokerUrl}...`);
const client = mqtt.connect(brokerUrl);

const received = {};

client.on('connect', () => {
  console.log('Connected! Subscribing to wildcard topics:', topics);
  client.subscribe(topics, (err) => {
    if (err) console.error('Subscription error:', err);
    else console.log('Successfully subscribed. Listening for 35 seconds...');
  });

  setTimeout(() => {
    console.log('\n===== 35s Capture Summary =====');
    const keys = Object.keys(received);
    if (keys.length === 0) {
      console.log('NO MESSAGES RECEIVED on any topic during this 35-second window!');
    } else {
      console.log(`Received messages on ${keys.length} topics:`);
      for (const t of keys) {
        console.log(`\nTopic: ${t}`);
        console.log(`Count: ${received[t].count}`);
        console.log(`Last Payload: ${JSON.stringify(received[t].lastPayload)}`);
      }
    }
    client.end();
    process.exit(0);
  }, 35000);
});

client.on('message', (topic, payload) => {
  const str = payload.toString();
  if (!received[topic]) {
    received[topic] = { count: 0, lastPayload: null };
    console.log(`[FIRST MESSAGE] on ${topic}: ${str.slice(0, 100)}`);
  }
  received[topic].count++;
  try {
    received[topic].lastPayload = JSON.parse(str);
  } catch {
    received[topic].lastPayload = str;
  }
});

client.on('error', (err) => {
  console.error('MQTT Error:', err);
});
