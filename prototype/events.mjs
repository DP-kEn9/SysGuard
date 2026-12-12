// Snapshot builder accepts normalized observations from multiple simulated sources.
export function snapshot(events, chain, through = Infinity) {
  const selected = events.filter(e => e.chain === chain && e.seq <= through).sort((a, b) => a.seq - b.seq);
  const ids = new Set();
  let last = 0;
  for (const event of selected) {
    if (!event.id || ids.has(event.id) || !Number.isSafeInteger(event.seq) || event.seq <= last ||
        !event.actor || !/^[a-z]+\.[a-z]+$/.test(event.type) || (event.parent && !ids.has(event.parent))) {
      throw new Error('事件顺序、标识或父指针无效');
    }
    ids.add(event.id);
    last = event.seq;
  }
  return structuredClone(selected);
}
