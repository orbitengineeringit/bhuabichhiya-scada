import mqtt from 'mqtt';

const brokerUrl = 'mqtt://broker.hivemq.com:1883';
console.log(`Connecting to ${brokerUrl}...`);
const client = mqtt.connect(brokerUrl);

const discoveredTopics = new Map();

client.on('connect', () => {
  console.log('Subscribing to Orbit/# ...');
  client.subscribe('Orbit/#', (err) => {
    if (err) console.error('Subscription error:', err);
    else console.log('Listening to all Orbit/# topics for 30 seconds...');
  });

  setTimeout(() => {
    console.log('\n===== ALL DISCOVERED TOPICS UNDER Orbit/# =====');
    if (discoveredTopics.size === 0) {
      console.log('No topics received at all under Orbit/#');
    } else {
      for (const [topic, info] of discoveredTopics.entries()) {
        console.log(`Topic: ${topic} | Count: ${info.count} | Sample: ${JSON.stringify(info.sample)}`);
      }
    }
    client.end();
    process.exit(0);
  }, 30000);
});

client.on('message', (topic, payload) => {
  const str = payload.toString();
  if (!discoveredTopics.has(topic)) {
    console.log(`[NEW TOPIC DISCOVERED]: ${topic}`);
    let sample = str.slice(0, 100);
    try { sample = JSON.parse(str); } catch {}
    discoveredTopics.set(topic, { count: 1, sample });
  } else {
    discoveredTopics.get(topic).count++;
  }
});
