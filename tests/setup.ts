import { execFileSync } from 'node:child_process'

export default () => {
  execFileSync('pnpm', ['db:migrate'], { stdio: 'inherit' })
}
