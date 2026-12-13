import { strict as assert } from 'node:assert'
const args = process.argv.slice(2)
assert.equal(args[0], 'event')
assert.equal(args[1], 'consume')
assert.equal(args[args.indexOf('--as') + 1], 'bot')
assert.equal(args[args.indexOf('--profile') + 1], 'yebot')
assert(args.includes('--jq'))
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
process.stderr.write('[event] ready event_key=' + args[2] + '\n')
setTimeout(() => {
  const event = {
    type: args[2],
    event_id: 'event',
    message_id: 'message',
    chat_id: 'oc_sample',
    sender_id: 'me'
  }
  process.stdout.write(JSON.stringify(event).slice(0, 20))
  setTimeout(() => process.stdout.write(JSON.stringify(event).slice(20) + '\n'), 10)
}, 12)
