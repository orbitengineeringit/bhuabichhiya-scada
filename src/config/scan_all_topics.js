import mqtt from 'mqtt';

const brokerUrl = 'mqtt://broker.hivemq.com:1883';
const client = mqtt.connect(brokerUrl);

client.on('connect', () => {
  console.log('Connected! Subscribing to # wildcard for 15 seconds to filter all Orbit and Bichiya topics...');
  client.subscribe('Orbit/#');
  client.subscribe('Bhua/#');
  client.subscribe('Bicchiya/#');
  client.subscribe('bichiya/#');
  client.subscribe('OES/#');

  const topics = new Map();

  client.on('message', (t, p) => {
    const s = p.toString();
    if (!topics.has(t)) {
      topics.set(t, { count: 1, sample: s.slice(0, 150) });
    } else {
      topics.get(t).count++;
    }
  });

  setTimeout(() => {
    console.log('\n--- Discovered Topics & Samples ---');
    for (const [t, data] of topics.entries()) {
      console.log(`Topic: ${t} (${data.count} msgs)`);
      console.log(`Sample: ${data.sample}\n`);
    }
    client.end();
    process.exit(0);
  }, 15000);
});
