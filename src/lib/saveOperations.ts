// Three compact UUIDs per property stay under Drive's 124-byte key + value limit.
// Update the history in the same Drive revision as the text, under the diary lease.
const keys = Array.from({ length: 8 }, (_, i) => 'lingerOps' + i)
const valid = /^[a-f0-9]{32}$/

export function saveOperation(properties: Record<string, string> | undefined, id: string) {
  const token = id.replaceAll('-', '').toLowerCase()
  if (!valid.test(token)) throw new Error('Invalid save operation ID')
  const history = keys.flatMap(key => (properties?.[key] ?? '').split(',').filter(v => valid.test(v)))
  const recent = [token, ...history.filter(v => v !== token)]
  const appProperties: Record<string, string> = {}
  keys.forEach((key, i) => {
    const chunk = recent.slice(i * 3, i * 3 + 3)
    if (chunk.length) appProperties[key] = chunk.join(',')
  })
  return { replay: history.includes(token), full: history.length >= keys.length * 3, appProperties }
}

// Drive versions increase monotonically. Once the window fills, an old base
// cannot establish that an absent ID was never committed. Require review.
export function outsideHistory(base: string | null | undefined, current?: string) {
  if (!base || !current || !/^\d+$/.test(base) || !/^\d+$/.test(current)) return true
  const delta = BigInt(current) - BigInt(base)
  return delta < 0n || delta > BigInt(keys.length * 3)
}
