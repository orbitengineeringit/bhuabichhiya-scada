import mqtt from 'mqtt';

const brokerUrl = 'mqtt://broker.hivemq.com:1883';
const client = mqtt.connect(brokerUrl);

const topicsToCheck = [
  'Orbit/BuaBicchiya/#',
  'Orbit/OHT0000000001',
  'Orbit/OHT0000000002',
  'Orbit/OHT0000000003',
  'Orbit/OHT01/#',
  'Orbit/OHT02/#',
  'Orbit/OHT03/#',
  'Orbit/WTP/#',
  'Orbit/WTP0000000001',
  'Orbit/BuaBicchiya/WTP0000000001',
  'Orbit/BuaBicchiya/OHT0000000001',
  'Orbit/BuaBicchiya/OHT0000000002',
  'Orbit/BuaBicchiya/OHT0000000003',
  'Orbit/INTAKE0000001',
  'Orbit/BuaBicchiya/INTAKE0000001'
];

client.on('connect', () => {
  console.log('Subscribing to legacy and alternative topics...');
  client.subscribe(topicsToCheck, (err) => {
    if (err) console.error(err);
    else console.log('Subscribed. Listening for 12 seconds...');
  });

  const received = new Map();

  client.on('message', (t, p) => {
    const s = p.toString();
    if (!received.has(t)) {
      received.set(t, { count: 1, sample: s });
      console.log(`[PACKET RECEIVED] Topic: ${t} -> ${s.slice(0, 100)}`);
    } else {
      received.get(t).count++;
    }
  });

  setTimeout(() => {
    console.log('\n===== RESULT OF ALTERNATIVE / LEGACY TOPICS =====');
    for (const [t, d] of received.entries()) {
      console.log(`Topic: ${t} | Count: ${d.count} | Sample: ${d.sample}`);
    }
    client.end();
    process.exit(0);
  }, 12000);
});
