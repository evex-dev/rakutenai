import { User } from '../chat.ts'

const user = await User.create()
const thread = await user.createThread()

try {
  for await (const chunk of thread.sendMessage({
    mode: 'USER_INPUT',
    contents: [{ type: 'text', text: process.argv[2] ?? 'こんにちは！' }],
  })) {
    if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
    else if (chunk.type === 'usage') {
      console.log('\n[usage]', chunk.usage, 'total:', chunk.totalUsage)
    } else if (chunk.type === 'error') {
      console.error('\n[error]', chunk.code, chunk.message)
      process.exitCode = 1
    }
  }
  console.log()
} finally {
  thread.close()
}
