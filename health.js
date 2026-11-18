import { createConnection, isIPv4 } from 'node:net';

export function readTargets(config = '{}') {
  const targets = JSON.parse(config);
  if (!targets || typeof targets !== 'object' || Array.isArray(targets))
    throw new Error('DNS_HEALTH_TARGETS must be a JSON object mapping IPv4 addresses to TCP ports.');
  for (const [ip, port] of Object.entries(targets)) {
    if (!isIPv4(ip) || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error('Invalid IPv4 address or TCP port in DNS_HEALTH_TARGETS.');
  }
  return Object.entries(targets);
}

export function tcpProbe(ip, port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: ip, port });
    function finish(ok) { socket.destroy(); resolve(ok); }
    socket.setTimeout(1000, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('connect', () => finish(true));
  });
}

export function startHealth(targets, probe = tcpProbe, interval = 10000) {
  const failures = new Map();
  let stopped = false;
  let timer;
  async function cycle() {
    for (let i = 0; i < targets.length && !stopped; i += 8) {
      await Promise.all(targets.slice(i, i + 8).map(async ([ip, port]) => {
        const ok = await probe(ip, port);
        failures.set(ip, ok ? 0 : Math.min(2, (failures.get(ip) ?? 0) + 1));
      }));
    }
    if (!stopped && targets.length) timer = setTimeout(cycle, interval);
  }
  void cycle();
  return {
    isAvailable: ip => (failures.get(ip) ?? 0) < 2,
    stop() { stopped = true; clearTimeout(timer); }
  };
}
