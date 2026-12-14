// Named-assertion reporter for the checks under scripts/checks/.
// One responsibility: turn a series of named assertions into a readable verdict and
// the matching exit status. It knows nothing about what is being checked.
import { writeSync } from 'node:fs'

/** Synchronous line writer: a redirected pipe loses console.log output when the
 *  process exits right after it (the SKIP paths do), so write the fd directly. */
function line(text) {
  writeSync(1, text + '\n')
}

export function createReporter(subject) {
  let failed = 0
  return {
    /** Run one named assertion; await it so an async check cannot escape the verdict. */
    async check(name, fn) {
      try {
        await fn()
        line(`  PASS ${name}`)
      } catch (error) {
        failed += 1
        line(`  FAIL ${name}: ${error.message}`)
      }
    },
    /** Print the verdict and exit with the matching status. */
    finish() {
      line(failed === 0 ? `${subject}: PASS` : `${subject}: ${failed} FAILED`)
      process.exit(failed === 0 ? 0 : 1)
    },
  }
}

/** Announce a skipped check and exit successfully (no host install, no build). */
export function skip(subject, why) {
  line(`${subject}: SKIP (${why})`)
  process.exit(0)
}
