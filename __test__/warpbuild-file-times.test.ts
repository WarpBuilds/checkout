import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  afterAll
} from '@jest/globals'
import {ChildProcess, execFileSync, spawn} from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// Capture what the action logs and saves for the post step.
const savedState: {[name: string]: string} = {}
let infos: string[] = []
let warnings: string[] = []
jest.unstable_mockModule('@actions/core', () => ({
  debug: jest.fn(),
  info: jest.fn((message: string) => {
    infos.push(message)
  }),
  warning: jest.fn((message: string) => {
    warnings.push(`${message}`)
  }),
  error: jest.fn(),
  startGroup: jest.fn(),
  endGroup: jest.fn(),
  setOutput: jest.fn(),
  getState: jest.fn(() => ''),
  saveState: jest.fn((name: string, value: string) => {
    savedState[name] = value
  })
}))

const fileTimes = await import('../src/warpbuild/file-times.js')
const gitCommandManager = await import('../src/git-command-manager.js')
type IGitCommandManager =
  import('../src/git-command-manager.js').IGitCommandManager
type IGitSourceSettings =
  import('../src/git-source-settings.js').IGitSourceSettings

const NS = 1_000_000_000n
const TIMEOUT = 60_000

// Keep the developer's git config out of the tests.
const ENV: {[key: string]: string} = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com'
}
const savedEnv: {[key: string]: string | undefined} = {}

let tempRoot: string
let origin: string
let work: string
let stateDir: string
let bootIdFile: string
const unblockers: ChildProcess[] = []

type Snapshot = Map<string, fs.BigIntStats>
interface Job {
  before: Snapshot // as git wrote the work tree
  after: Snapshot // after the pass
  ms: number // time of the pass
}
type Content = string | {link: string} | null

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    // Jest gives a test its own copy of process.env, and a child process does not get it by default.
    env: process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

// Applies the changes in the origin repository and commits them. Null deletes a path.
function commit(files: {[file: string]: Content}): string {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(origin, file)
    fs.rmSync(target, {recursive: true, force: true})
    if (content === null) {
      continue
    }
    fs.mkdirSync(path.dirname(target), {recursive: true})
    if (typeof content === 'string') {
      fs.writeFileSync(target, content)
    } else {
      fs.symlinkSync(content.link, target)
    }
  }
  git(origin, 'add', '--all')
  git(origin, 'commit', '--quiet', '--allow-empty', '--message', 'test')
  return git(origin, 'rev-parse', 'HEAD').trim()
}

function snapshot(): Snapshot {
  const result: Snapshot = new Map()
  const walk = (rel: string): void => {
    const abs = rel === '.' ? work : path.join(work, rel)
    const stats = fs.lstatSync(abs, {bigint: true})
    result.set(rel, stats)
    if (stats.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) {
        if (rel !== '.' || name !== '.git') {
          walk(rel === '.' ? name : `${rel}/${name}`)
        }
      }
    }
  }
  walk('.')
  return result
}

function settingsFor(restoreFileTimes: boolean): IGitSourceSettings {
  return {
    repositoryOwner: 'octocat',
    repositoryName: 'hello-world',
    repositoryPath: work,
    restoreFileTimes,
    lfs: false,
    sparseCheckout: undefined,
    sparseCheckoutConeMode: true
  } as unknown as IGitSourceSettings
}

// One job on a new VM with the saved drive: the runner turns job-id into prev-job-id and writes
// the boot copy, git writes a fresh work tree at the same path, then the action's pass runs.
async function startJob(
  commitSha: string,
  options: {
    input?: boolean
    config?: {[key: string]: string}
    git?: IGitCommandManager
    rotate?: boolean // false: a start script of an older version, which keeps the ids
    bootCopy?: 'missing' | 'empty' | 'different'
    prepare?: () => void // runs just before the pass
    maxTreeEntries?: number
    maxListBytes?: number
    reused?: boolean
  } = {}
): Promise<Job> {
  const jobIdFile = path.join(stateDir, 'job-id')
  if (options.rotate ?? true) {
    fs.rmSync(path.join(stateDir, 'prev-job-id'), {force: true})
    try {
      fs.renameSync(jobIdFile, path.join(stateDir, 'prev-job-id'))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err
      }
    }
    fs.writeFileSync(jobIdFile, `${crypto.randomUUID()}\n`)
  }
  fs.rmSync(bootIdFile, {force: true})
  if (options.bootCopy === 'empty') {
    fs.writeFileSync(bootIdFile, '')
  } else if (options.bootCopy === 'different') {
    fs.writeFileSync(bootIdFile, `${crypto.randomUUID()}\n`)
  } else if (options.bootCopy !== 'missing') {
    fs.copyFileSync(jobIdFile, bootIdFile)
  }

  fs.rmSync(work, {recursive: true, force: true})
  fs.mkdirSync(work)
  git(work, 'init', '--quiet')
  for (const [key, value] of Object.entries(options.config ?? {})) {
    git(work, 'config', key, value)
  }
  git(work, 'fetch', '--quiet', origin, '+refs/heads/*:refs/remotes/origin/*')
  git(work, 'checkout', '--quiet', '--force', commitSha)

  for (const key of Object.keys(savedState)) {
    delete savedState[key]
  }
  options.prepare?.()
  const before = snapshot()
  const manager =
    options.git ??
    (await gitCommandManager.createCommandManager(work, false, false))
  const started = Date.now()
  await fileTimes.restore(
    settingsFor(options.input ?? true),
    manager,
    options.reused ?? false,
    {maxTreeEntries: options.maxTreeEntries, maxListBytes: options.maxListBytes}
  )
  return {before, after: snapshot(), ms: Date.now() - started}
}

// The post step.
async function endJob(jobStatus = 'success'): Promise<void> {
  await fileTimes.seal(
    work,
    savedState['fileTimesListPath'] ?? '',
    savedState['fileTimesJobId'] ?? '',
    jobStatus
  )
}

function mtime(snap: Snapshot, p: string): bigint {
  const stats = snap.get(p)
  if (!stats) {
    throw new Error(`'${p}' is not in the work tree`)
  }
  return stats.mtimeNs
}

function allPaths(job: Job): string[] {
  return [...job.after.keys()]
}

// The paths share one new whole-second time, later than every time before it.
function expectNewTime(job: Job, paths: string[], earlier: Snapshot[]): bigint {
  const times = new Set(paths.map(p => mtime(job.after, p)))
  expect(times.size).toBe(1)
  const [time] = [...times]
  expect(time % NS).toBe(0n)
  for (const snap of [job.before, ...earlier]) {
    for (const [p, stats] of snap) {
      expect([p, time > stats.mtimeNs]).toEqual([p, true])
    }
  }
  return time
}

function expectKept(job: Job, earlier: Job, paths: string[]): void {
  for (const p of paths) {
    expect([p, mtime(job.after, p)]).toEqual([p, mtime(earlier.after, p)])
  }
}

// Byte for byte and time for time as git wrote it.
function expectUntouched(job: Job): void {
  expect([...job.after.keys()]).toEqual([...job.before.keys()])
  for (const [p, stats] of job.before) {
    const after = job.after.get(p)
    expect([p, after?.mtimeNs, after?.ctimeNs]).toEqual([
      p,
      stats.mtimeNs,
      stats.ctimeNs
    ])
  }
}

function listFile(): string {
  const folder = path.join(stateDir, 'checkout-file-times')
  const files = fs.readdirSync(folder).filter(f => f.endsWith('.json'))
  expect(files).toHaveLength(1)
  return path.join(folder, files[0])
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

// A FIFO, a link to a device, or a file above the cap whose content is still valid after trimming.
function plantFault(file: string, kind: 'fifo' | 'device' | 'large'): void {
  if (kind === 'large') {
    const padding = file.endsWith('.json') ? 64 * 1024 * 1024 : 1024
    const text = fs.readFileSync(file, 'utf8').trimEnd()
    fs.writeFileSync(file, `${text}${' '.repeat(padding)}\n`)
    return
  }
  fs.rmSync(file, {force: true})
  if (kind === 'device') {
    fs.symlinkSync('/dev/zero', file)
    return
  }
  execFileSync('mkfifo', [file])
  // A blocking read of the FIFO waits for this writer, so a hang ends late instead of never.
  unblockers.push(
    spawn(
      process.execPath,
      [
        '-e',
        'setTimeout(() => require("fs").closeSync(require("fs").openSync(process.argv[1], "w")), 5000)',
        file
      ],
      {stdio: 'ignore'}
    )
  )
}

function expectCleanGit(): void {
  // These two do not refresh the index, so they run before `git status` writes it.
  git(work, 'diff-files', '--quiet')
  git(work, 'diff-index', '--quiet', 'HEAD')
  expect(git(work, 'status', '--porcelain')).toBe('')
  expect(git(work, 'describe', '--always', '--dirty')).not.toContain('-dirty')
}

describe('warpbuild file times', () => {
  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-file-times-'))
    const globalConfig = path.join(tempRoot, 'gitconfig')
    fs.writeFileSync(globalConfig, '')
    for (const [key, value] of Object.entries({
      ...ENV,
      GIT_CONFIG_GLOBAL: globalConfig,
      WARPBUILD_CHECKOUT_STATE_DIR: path.join(tempRoot, 'state'),
      WARPBUILD_CHECKOUT_BOOT_ID_FILE: path.join(tempRoot, 'boot-id')
    })) {
      savedEnv[key] = process.env[key]
      process.env[key] = value
    }
  })

  beforeEach(() => {
    origin = path.join(tempRoot, 'origin')
    work = path.join(tempRoot, 'work')
    stateDir = path.join(tempRoot, 'state')
    bootIdFile = path.join(tempRoot, 'boot-id')
    for (const folder of [
      origin,
      work,
      stateDir,
      path.join(tempRoot, 'outside')
    ]) {
      fs.rmSync(folder, {recursive: true, force: true})
    }
    fs.mkdirSync(stateDir)
    fs.mkdirSync(origin)
    git(origin, 'init', '--quiet', '--initial-branch=main')
    infos = []
    warnings = []
  })

  afterEach(() => {
    for (const child of unblockers.splice(0)) {
      child.kill('SIGKILL')
    }
  })

  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
    fs.rmSync(tempRoot, {recursive: true, force: true})
  })

  it(
    'keeps every time when nothing changed (case 1)',
    async () => {
      const c1 = commit({
        'src/lib/a.rs': 'a',
        'src/main.rs': 'fn main() {}',
        'README.md': 'readme',
        link: {link: 'README.md'}
      })
      const job1 = await startJob(c1)
      await endJob()
      // The first job has no list: every path gets the new time.
      expectNewTime(job1, allPaths(job1), [])

      const job2 = await startJob(c1)
      await endJob()
      expect(allPaths(job2)).toEqual(allPaths(job1))
      expectKept(job2, job1, allPaths(job1))

      // Job 2 set no new time, so it did not wait, and its list has no time in the future.
      const job3 = await startJob(c1)
      await endJob()
      expectKept(job3, job1, allPaths(job1))
      expect(warnings).toEqual([])
    },
    TIMEOUT
  )

  it(
    'gives a changed file and its folders the new time (case 2)',
    async () => {
      const c1 = commit({
        'src/lib/a.rs': 'a1',
        'src/lib/b.rs': 'b',
        'src/main.rs': 'fn main() {}',
        'docs/readme.md': 'docs'
      })
      const c2 = commit({'src/lib/a.rs': 'a2, longer'})
      const job1 = await startJob(c1)
      await endJob()
      const job2 = await startJob(c2)
      await endJob()

      expectNewTime(job2, ['src/lib/a.rs', 'src/lib', 'src', '.'], [job1.after])
      expectKept(job2, job1, [
        'src/lib/b.rs',
        'src/main.rs',
        'docs',
        'docs/readme.md'
      ])
    },
    TIMEOUT
  )

  it(
    'gives a file changed with the same size the new time (case 3)',
    async () => {
      const c1 = commit({'main.rs': 'fn main() { 1 }', 'lib.rs': 'lib'})
      const c2 = commit({'main.rs': 'fn main() { 2 }'})
      const job1 = await startJob(c1)
      await endJob()
      const job2 = await startJob(c2)
      await endJob()

      expect(job2.after.get('main.rs')?.size).toBe(
        job1.after.get('main.rs')?.size
      )
      expectNewTime(job2, ['main.rs', '.'], [job1.after])
      expectKept(job2, job1, ['lib.rs'])
    },
    TIMEOUT
  )

  it(
    'does not give back a first time to a file that is changed back (case 4)',
    async () => {
      const c1 = commit({'f.txt': 'A', 'other.txt': 'other'})
      const c2 = commit({'f.txt': 'B'})
      const c3 = commit({'f.txt': 'A'})
      const job1 = await startJob(c1)
      await endJob()
      const job2 = await startJob(c2)
      await endJob()
      const job3 = await startJob(c3)
      await endJob()

      const t3 = expectNewTime(job3, ['f.txt', '.'], [job1.after, job2.after])
      expect(t3).not.toBe(mtime(job1.after, 'f.txt'))
      expectKept(job3, job1, ['other.txt'])
    },
    TIMEOUT
  )

  it(
    'handles a deleted, added and renamed file and a deleted folder (case 5)',
    async () => {
      const c1 = commit({
        'a/x.txt': 'x',
        'a/y.txt': 'y',
        'b/z.txt': 'z',
        'c/w.txt': 'w',
        'top.txt': 'top'
      })
      const c2 = commit({
        'a/y.txt': null,
        'a/new.txt': 'new',
        'b/z.txt': null,
        'b/z2.txt': 'z',
        c: null
      })
      const job1 = await startJob(c1)
      await endJob()
      const job2 = await startJob(c2)
      await endJob()

      expect(job2.after.has('a/y.txt')).toBe(false)
      expect(job2.after.has('c')).toBe(false)
      expectNewTime(
        job2,
        ['a/new.txt', 'a', 'b/z2.txt', 'b', '.'],
        [job1.after]
      )
      expectKept(job2, job1, ['a/x.txt', 'top.txt'])
    },
    TIMEOUT
  )

  it(
    'keeps no time after a job that did not run the pass (case 7, input off)',
    async () => {
      const c1 = commit({'a.txt': 'a1', 'b.txt': 'b'})
      const c2 = commit({'a.txt': 'a2'})
      const job1 = await startJob(c1)
      await endJob()
      const list = fs.readFileSync(listFile(), 'utf8')

      // A job with the input off builds other content on the drive.
      const job2 = await startJob(c2, {input: false})
      await endJob()
      expectUntouched(job2)
      expect(fs.readFileSync(listFile(), 'utf8')).toBe(list)
      expect(savedState).toEqual({})

      // The list says c1, as the work tree does, but the drive has the output of c2.
      const job3 = await startJob(c1)
      await endJob()
      expectNewTime(job3, allPaths(job3), [job1.after, job2.after])
      expect(warnings).toEqual([])
    },
    TIMEOUT
  )

  it(
    'keeps no time when the post step did not run (case 8)',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const job1 = await startJob(c1)
      const job2 = await startJob(c1)
      await endJob()

      expectNewTime(job2, allPaths(job2), [job1.after])
      expect(infos.join('\n')).toContain('did not seal')
    },
    TIMEOUT
  )

  it(
    'gives a new time to paths that the build changed (case 9)',
    async () => {
      const c1 = commit({
        'gen/version.txt': 'v1',
        'same.txt': 'AAAA',
        'docs/a.md': 'a',
        'keep.txt': 'keep'
      })
      const job1 = await startJob(c1)

      // The build rewrites a tracked file, writes a file with the same size and puts its old
      // mtime back, and adds an output to a source folder.
      fs.writeFileSync(path.join(work, 'gen/version.txt'), 'v1-dirty')
      const sameFile = path.join(work, 'same.txt')
      const sameTime = Number(mtime(job1.after, 'same.txt') / NS)
      fs.writeFileSync(sameFile, 'BBBB')
      fs.utimesSync(sameFile, sameTime, sameTime)
      expect(fs.lstatSync(sameFile, {bigint: true}).mtimeNs).toBe(
        mtime(job1.after, 'same.txt')
      )
      fs.writeFileSync(path.join(work, 'docs/output.html'), 'output')
      await endJob()

      const job2 = await startJob(c1)
      await endJob()
      expectNewTime(job2, ['gen/version.txt', 'same.txt', 'docs'], [job1.after])
      expectKept(job2, job1, ['keep.txt', 'docs/a.md', 'gen', '.'])
    },
    TIMEOUT
  )

  it(
    'sets the time of a symbolic link and not of its target (case 10)',
    async () => {
      const outside = path.join(tempRoot, 'outside.txt')
      fs.writeFileSync(outside, 'outside')
      fs.utimesSync(outside, 1_000_000_000, 1_000_000_000)
      const outsideBefore = fs.lstatSync(outside, {bigint: true})
      const c1 = commit({
        'target.txt': 'target',
        'target2.txt': 'target2',
        'link-in': {link: 'target.txt'},
        'link-out': {link: outside}
      })
      const c2 = commit({'link-in': {link: 'target2.txt'}})

      const job1 = await startJob(c1)
      await endJob()
      expect(job1.after.get('link-in')?.isSymbolicLink()).toBe(true)
      expectNewTime(job1, allPaths(job1), [])
      const job2 = await startJob(c1)
      await endJob()
      expectKept(job2, job1, allPaths(job1))

      // A build tool reads the time of target2.txt through the link, so a new target keeps no
      // time for any path. The job after keeps the times again.
      const job3 = await startJob(c2)
      await endJob()
      expectNewTime(job3, allPaths(job3), [job2.after])
      expect(infos.join('\n')).toContain(
        'no matching entry for the link "link-in"'
      )
      const job4 = await startJob(c2)
      await endJob()
      expectKept(job4, job3, allPaths(job3))

      const outsideAfter = fs.lstatSync(outside, {bigint: true})
      expect(outsideAfter.mtimeNs).toBe(outsideBefore.mtimeNs)
      expect(outsideAfter.ctimeNs).toBe(outsideBefore.ctimeNs)
    },
    TIMEOUT
  )

  it(
    'keeps no time after a job changed a link, or when a file becomes a link',
    async () => {
      const c1 = commit({
        'a.txt': 'a',
        'b.txt': 'b',
        'c.txt': 'c',
        link: {link: 'a.txt'}
      })
      const c2 = commit({'c.txt': {link: 'b.txt'}})

      const job1 = await startJob(c1)
      await endJob()
      await startJob(c1)
      fs.rmSync(path.join(work, 'link'))
      fs.symlinkSync('b.txt', path.join(work, 'link'))
      await endJob()

      // The output of the last job was built through the changed link.
      infos = []
      const job3 = await startJob(c1)
      await endJob()
      expect(fs.readlinkSync(path.join(work, 'link'))).toBe('a.txt')
      expectNewTime(job3, allPaths(job3), [job1.after])
      expect(infos.join('\n')).toContain(
        'no matching entry for the link "link"'
      )
      const job4 = await startJob(c1)
      await endJob()
      expectKept(job4, job3, allPaths(job3))

      infos = []
      const job5 = await startJob(c2)
      await endJob()
      expect(fs.readlinkSync(path.join(work, 'c.txt'))).toBe('b.txt')
      expectNewTime(job5, allPaths(job5), [job4.after])
      expect(infos.join('\n')).toContain(
        'no matching entry for the link "c.txt"'
      )
    },
    TIMEOUT
  )

  it(
    'keeps the times when a link is not on disk as a link (sparse checkout, core.symlinks false)',
    async () => {
      const c1 = commit({
        'a/link': {link: '../b/x.txt'},
        'b/x.txt': 'x',
        'b/y.txt': 'y'
      })

      const sparse = {
        prepare: () => {
          git(work, 'sparse-checkout', 'set', '--cone', 'b')
        }
      }
      const job1 = await startJob(c1, sparse)
      await endJob()
      expect(job1.after.has('a/link')).toBe(false)
      infos = []
      const job2 = await startJob(c1, sparse)
      await endJob()
      expectKept(job2, job1, allPaths(job1))
      expect(infos.join('\n')).not.toContain('no time is kept')

      const noLinks = {config: {'core.symlinks': 'false'}}
      const job3 = await startJob(c1, noLinks)
      await endJob()
      expect(job3.after.get('a/link')?.isFile()).toBe(true)
      infos = []
      const job4 = await startJob(c1, noLinks)
      await endJob()
      // Git wrote the link as a file, so the pass leaves it with the time that git gave it.
      const placeholder = [job4.before, job4.after].map(snap => {
        const stats = snap.get('a/link')
        return [stats?.mtimeNs, stats?.ctimeNs]
      })
      expect(placeholder[1]).toEqual(placeholder[0])
      expectKept(
        job4,
        job3,
        allPaths(job3).filter(p => p !== 'a/link')
      )
      expect(infos.join('\n')).not.toContain('no time is kept')
    },
    TIMEOUT
  )

  it(
    'keeps no time when .gitattributes or core.autocrlf changes (case 11)',
    async () => {
      // No line ends, so neither change alters the bytes on disk: only the salt differs.
      const c1 = commit({'a.txt': 'alpha', 'b/c.txt': 'gamma'})
      const c2 = commit({'b/.gitattributes': '*.bin binary'})
      const job1 = await startJob(c1)
      await endJob()
      const job2 = await startJob(c2)
      await endJob()
      expect(job2.after.get('a.txt')?.size).toBe(job1.after.get('a.txt')?.size)
      expectNewTime(job2, allPaths(job2), [job1.after])

      const crlf = {config: {'core.autocrlf': 'true'}}
      const job3 = await startJob(c2, crlf)
      await endJob()
      expectNewTime(job3, allPaths(job3), [job2.after])

      // The same settings again: the times are kept.
      const job4 = await startJob(c2, crlf)
      await endJob()
      expectKept(job4, job3, allPaths(job3))
    },
    TIMEOUT
  )

  it(
    'leaves a clean git state (case 13)',
    async () => {
      const c1 = commit({
        'a.txt': 'a',
        'd/b.txt': 'b',
        link: {link: 'a.txt'}
      })
      const c2 = commit({'d/b.txt': 'b2'})
      for (const sha of [c1, c2, c2]) {
        await startJob(sha)
        expectCleanGit()
        await endJob()
      }
    },
    TIMEOUT
  )

  it(
    'uses a new time after a list time that is later than now (case 14)',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const job1 = await startJob(c1)
      await endJob()
      const file = listFile()
      const list = JSON.parse(fs.readFileSync(file, 'utf8'))
      const future = Math.floor(Date.now() / 1000) + 3
      list.entries['a.txt'][3] = future
      fs.writeFileSync(file, JSON.stringify(list))

      const job2 = await startJob(c1)
      const t2 = expectNewTime(job2, allPaths(job2), [job1.after])
      expect(t2 > BigInt(future) * NS).toBe(true)
      // The pass waited, so no file has a time in the future.
      expect(BigInt(Date.now()) * 1_000_000n >= t2).toBe(true)
      expect(infos.join('\n')).toContain('later than now')
    },
    TIMEOUT
  )

  it(
    'changes no time while the high water is one day after now (case 14)',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      await startJob(c1)
      await endJob()
      const file = listFile()
      const list = JSON.parse(fs.readFileSync(file, 'utf8'))
      list.highWater = Math.floor(Date.now() / 1000) + 86_400
      fs.writeFileSync(file, JSON.stringify(list))

      // Each job before that time skips. The list stays, open, with its times, so that later
      // new times stay later.
      for (let job = 2; job <= 3; job++) {
        warnings = []
        const result = await startJob(c1)
        await endJob()
        expectUntouched(result)
        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toContain('clock is behind')
        const after = readJson(file)
        expect(after.state).toBe('open')
        expect(after.highWater).toBe(list.highWater)
        expect(after.entries).toEqual(list.entries)
        expect(savedState).toEqual({})
      }
    },
    TIMEOUT
  )

  it(
    'touches nothing when the input is off (case 15)',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b', link: {link: 'a.txt'}})
      const stub = {
        lsTree: jest.fn(),
        revParse: jest.fn(),
        getEffectiveConfig: jest.fn(),
        tryRefreshIndex: jest.fn()
      }
      const job = await startJob(c1, {
        input: false,
        git: stub as unknown as IGitCommandManager
      })
      await endJob()

      expectUntouched(job)
      for (const method of Object.values(stub)) {
        expect(method).not.toHaveBeenCalled()
      }
      expect(fs.existsSync(path.join(stateDir, 'checkout-file-times'))).toBe(
        false
      )
      expect(savedState).toEqual({})
      expect(infos).toEqual([])
      expect(warnings).toEqual([])
    },
    TIMEOUT
  )

  const places = ['job-id', 'prev-job-id', 'boot copy', 'list'] as const
  const kinds = ['fifo', 'device', 'large'] as const
  it.each(places.flatMap(place => kinds.map(kind => [place, kind] as const)))(
    'returns fast and keeps no time with a bad file at %s (%s)',
    async (place, kind) => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const job1 = await startJob(c1)
      await endJob()
      const list = listFile()
      const file = {
        'job-id': path.join(stateDir, 'job-id'),
        'prev-job-id': path.join(stateDir, 'prev-job-id'),
        'boot copy': bootIdFile,
        list
      }[place]

      const job2 = await startJob(c1, {prepare: () => plantFault(file, kind)})
      await endJob()
      expect(job2.ms).toBeLessThan(4000)
      for (const p of allPaths(job2)) {
        expect([p, mtime(job2.after, p) === mtime(job1.after, p)]).toEqual([
          p,
          false
        ])
      }
      if (place === 'job-id' || place === 'boot copy') {
        // Treated as a boot that did not change the ids.
        expectUntouched(job2)
        expect(readJson(list).state).toBe('open')
        expect(savedState).toEqual({})
      } else {
        expectNewTime(job2, allPaths(job2), [job1.after])
      }
    },
    TIMEOUT
  )

  it(
    'writes nothing outside the state folder through a link',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      await startJob(c1)
      await endJob()
      const outside = path.join(tempRoot, 'outside')
      fs.mkdirSync(outside)
      const victim = path.join(outside, 'victim.txt')
      fs.writeFileSync(victim, 'victim')
      // The temp file name of the first version: the list path, the pid and '.tmp'.
      fs.symlinkSync(victim, `${listFile()}.${process.pid}.tmp`)
      await startJob(c1)
      await endJob()
      expect(fs.readdirSync(outside)).toEqual(['victim.txt'])
      expect(fs.readFileSync(victim, 'utf8')).toBe('victim')

      // A list folder that is a link to a folder outside, with a copy of the list in it.
      const listDir = path.join(stateDir, 'checkout-file-times')
      const list = listFile()
      fs.copyFileSync(list, path.join(outside, path.basename(list)))
      fs.rmSync(listDir, {recursive: true})
      fs.symlinkSync(outside, listDir)
      const contents = (): string[] =>
        fs
          .readdirSync(outside)
          .map(name => fs.readFileSync(path.join(outside, name), 'utf8'))
      const before = contents()
      const job3 = await startJob(c1)
      await endJob()
      expectUntouched(job3)
      expect(contents()).toEqual(before)
      expect(warnings.join('\n')).toContain('is not a real folder')
    },
    TIMEOUT
  )

  it.each(['missing', 'empty', 'different'] as const)(
    'opens every list when the boot copy is %s',
    async bootCopy => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const job1 = await startJob(c1)
      await endJob()
      const file = listFile()
      const other = path.join(path.dirname(file), 'other.json')
      fs.copyFileSync(file, other)
      const {highWater} = readJson(file)

      // A start script of an older version: it keeps the ids and writes no boot copy.
      infos = []
      const job2 = await startJob(c1, {rotate: false, bootCopy})
      await endJob()
      expectUntouched(job2)
      expect(savedState).toEqual({})
      // A missing boot copy is normal (a job container, an older start script): debug log only.
      expect(infos).toEqual(
        bootCopy === 'different'
          ? [expect.stringContaining('did not change the ids')]
          : []
      )
      for (const f of [file, other]) {
        const list = readJson(f)
        expect(list.state).toBe('open')
        expect(list.highWater).toBe(highWater)
        expect(Object.keys(list.entries)).toHaveLength(job1.after.size)
      }

      // Without the open state, this job would trust the list: its prev-job-id is the list's id.
      const job3 = await startJob(c1)
      await endJob()
      const t3 = expectNewTime(job3, allPaths(job3), [job1.after])
      expect(t3 > BigInt(highWater) * NS).toBe(true)
    },
    TIMEOUT
  )

  it(
    'does a normal checkout and prints nothing with the input on and no state folder',
    async () => {
      // The input is on by default, so every job without a Warp Drive takes this path.
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b', link: {link: 'a.txt'}})
      const missing = path.join(tempRoot, 'no-drive')
      const env = process.env['WARPBUILD_CHECKOUT_STATE_DIR']
      process.env['WARPBUILD_CHECKOUT_STATE_DIR'] = missing
      let job: Job
      try {
        job = await startJob(c1)
        await endJob()
      } finally {
        process.env['WARPBUILD_CHECKOUT_STATE_DIR'] = env
      }
      expectUntouched(job)
      expect(fs.existsSync(missing)).toBe(false)
      expect(savedState).toEqual({})
      expect(infos).toEqual([])
      expect(warnings).toEqual([])
    },
    TIMEOUT
  )

  it(
    'touches nothing when the state folder is set for a test without a boot copy file',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      await startJob(c1)
      await endJob()
      const file = listFile()
      const list = fs.readFileSync(file, 'utf8')
      const env = process.env['WARPBUILD_CHECKOUT_BOOT_ID_FILE']
      delete process.env['WARPBUILD_CHECKOUT_BOOT_ID_FILE']
      let job2: Job
      try {
        job2 = await startJob(c1)
      } finally {
        process.env['WARPBUILD_CHECKOUT_BOOT_ID_FILE'] = env
      }
      expectUntouched(job2)
      expect(fs.readFileSync(file, 'utf8')).toBe(list)
      expect(savedState).toEqual({})
    },
    TIMEOUT
  )

  it(
    'gives a new time to a path that changed its type',
    async () => {
      // A file that becomes a link keeps no time at all (see the test for links).
      const c1 = commit({x: 'file x', 'y/in.txt': 'in y', k: 'k'})
      const c2 = commit({x: null, 'x/in.txt': 'in x', y: 'file y'})
      const job1 = await startJob(c1)
      await endJob()
      const job2 = await startJob(c2)
      await endJob()

      expect(job2.after.get('x')?.isDirectory()).toBe(true)
      expect(fs.readFileSync(path.join(work, 'y'), 'utf8')).toBe('file y')
      expectNewTime(job2, ['x', 'x/in.txt', 'y', '.'], [job1.after])
      expectKept(job2, job1, ['k'])
      expectCleanGit()
    },
    TIMEOUT
  )

  it(
    'touches nothing in a tree with more entries than the cap',
    async () => {
      // Four entries: a.txt, d, d/b.txt, d/c.txt.
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b', 'd/c.txt': 'c'})
      const job1 = await startJob(c1, {maxTreeEntries: 3})
      expectUntouched(job1)
      expect(savedState).toEqual({})
      expect(infos.join('\n')).toContain('more than 3')

      const job2 = await startJob(c1, {maxTreeEntries: 4})
      expectNewTime(job2, allPaths(job2), [])
    },
    TIMEOUT
  )

  it(
    'drops the paths that a second checkout of the same folder changed',
    async () => {
      const a = commit({'d/same.txt': 's', 'd/chg.txt': 'A', 'top.txt': 't'})
      const b = commit({'d/chg.txt': 'B'})
      const job1 = await startJob(a)
      await endJob()

      await startJob(a)
      const saved = {...savedState}
      // The second checkout step of the job writes the other commit into the same folder.
      git(work, 'checkout', '--quiet', '--force', b)
      const manager = await gitCommandManager.createCommandManager(
        work,
        false,
        false
      )
      await fileTimes.restore(settingsFor(true), manager, true)
      expect(savedState).toEqual(saved)
      await endJob()

      const job3 = await startJob(a)
      await endJob()
      expectNewTime(job3, ['d/chg.txt'], [job1.after])
      expectKept(job3, job1, ['d/same.txt', 'top.txt'])
    },
    TIMEOUT
  )

  it(
    'keeps no time when prev-job-id is the same as job-id',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const job1 = await startJob(c1)
      await endJob()
      // A boot that copied job-id to prev-job-id and wrote no new id.
      fs.copyFileSync(
        path.join(stateDir, 'job-id'),
        path.join(stateDir, 'prev-job-id')
      )
      const job2 = await startJob(c1, {rotate: false})
      expectNewTime(job2, allPaths(job2), [job1.after])
    },
    TIMEOUT
  )

  it.each([
    ['31 days ahead', () => Math.floor(Date.now() / 1000) + 31 * 86_400],
    ['not a safe integer', () => 2 ** 53]
  ])(
    'drops a list with a high water %s, and the next job keeps times again',
    async (_name, highWater) => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const job1 = await startJob(c1)
      await endJob()
      const file = listFile()
      const list = readJson(file)
      list.highWater = highWater()
      fs.writeFileSync(file, JSON.stringify(list))

      const job2 = await startJob(c1)
      await endJob()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('is dropped')
      expectNewTime(job2, allPaths(job2), [job1.after])

      const job3 = await startJob(c1)
      await endJob()
      expectKept(job3, job2, allPaths(job2))
    },
    TIMEOUT
  )

  it(
    'writes an empty open list when the list would be larger than the cap',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const many: {[file: string]: string} = {}
      for (let i = 0; i < 20; i++) {
        many[`d/a-file-with-a-long-name-${i}.txt`] = `${i}`
      }
      const c2 = commit(many)
      await startJob(c1)
      await endJob()
      const file = listFile()
      const {highWater} = readJson(file)

      const job2 = await startJob(c2, {
        maxListBytes: fs.statSync(file).size + 100
      })
      await endJob()
      expect(infos.join('\n')).toContain('too large for kept file times')
      expect(savedState).toEqual({})
      // The high water is the new time of job 2, so that later new times stay later.
      const t2 = expectNewTime(job2, ['d/a-file-with-a-long-name-0.txt'], [])
      const after = readJson(file)
      expect(after.state).toBe('open')
      expect(after.entries).toEqual({})
      expect(BigInt(after.highWater) * NS).toBe(t2)
      expect(after.highWater > highWater).toBe(true)

      const job3 = await startJob(c2)
      await endJob()
      expectNewTime(job3, allPaths(job3), [job2.after])
    },
    TIMEOUT
  )

  it(
    'opens the lists on a boot that did not change the ids, also for a reused work tree',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      await startJob(c1)
      await endJob()
      const job2 = await startJob(c1, {
        rotate: false,
        bootCopy: 'missing',
        reused: true
      })
      expectUntouched(job2)
      expect(readJson(listFile()).state).toBe('open')
    },
    TIMEOUT
  )

  it(
    'keeps no time when .git/info/attributes changes',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const job1 = await startJob(c1)
      await endJob()
      const job2 = await startJob(c1, {
        prepare: () =>
          fs.writeFileSync(
            path.join(work, '.git', 'info', 'attributes'),
            '*.bin binary\n'
          )
      })
      await endJob()
      expectNewTime(job2, allPaths(job2), [job1.after])
    },
    TIMEOUT
  )

  it(
    'opens the lists fast past a FIFO and a link in the list folder',
    async () => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      await startJob(c1)
      await endJob()
      const list = listFile()
      const outside = path.join(tempRoot, 'outside')
      fs.mkdirSync(outside)
      const victim = path.join(outside, 'victim.json')
      fs.writeFileSync(victim, 'victim')
      fs.symlinkSync(victim, path.join(path.dirname(list), 'link.json'))
      plantFault(path.join(path.dirname(list), 'fifo.json'), 'fifo')

      const job2 = await startJob(c1, {rotate: false, bootCopy: 'missing'})
      expect(job2.ms).toBeLessThan(4000)
      expect(fs.readFileSync(victim, 'utf8')).toBe('victim')
      expect(readJson(list).state).toBe('open')
    },
    TIMEOUT
  )

  it(
    'keeps the times when the same config keys come in another order',
    async () => {
      // As `git lfs install --local` does from job to job.
      const keys = [
        ['filter.x.clean', 'cat'],
        ['filter.x.smudge', 'cat'],
        ['filter.x.process', 'none'],
        ['filter.x.required', 'true']
      ]
      const setKeys = (order: string[][]) => () => {
        for (const [key, value] of order) {
          git(work, 'config', key, value)
        }
      }
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const job1 = await startJob(c1, {prepare: setKeys(keys)})
      await endJob()
      const job2 = await startJob(c1, {prepare: setKeys([...keys].reverse())})
      await endJob()
      expectKept(job2, job1, allPaths(job1))
    },
    TIMEOUT
  )

  it(
    'keeps no time when the values of one config key come in another order',
    async () => {
      // Git uses the last value, so this is a real change.
      const setValues = (values: string[]) => () => {
        for (const value of values) {
          git(work, 'config', '--add', 'filter.x.smudge', value)
        }
      }
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const job1 = await startJob(c1, {prepare: setValues(['cat', 'tee'])})
      await endJob()
      const job2 = await startJob(c1, {prepare: setValues(['tee', 'cat'])})
      await endJob()
      expectNewTime(job2, allPaths(job2), [job1.after])
    },
    TIMEOUT
  )

  it.each([
    ['success', true],
    ['failure', false],
    ['cancelled', false],
    ['', false]
  ])(
    'seals the list only when the job status is success (%j)',
    async (jobStatus, sealed) => {
      const c1 = commit({'a.txt': 'a', 'd/b.txt': 'b'})
      const job1 = await startJob(c1)
      // The build: past the second of the pass's new time.
      await new Promise(resolve => setTimeout(resolve, 1100))
      const buildEnd = Math.floor(Date.now() / 1000)
      await endJob(jobStatus as string)
      const list = readJson(listFile())
      expect(list.state).toBe(sealed ? 'sealed' : 'open')
      expect(list.highWater).toBeGreaterThanOrEqual(buildEnd)

      const job2 = await startJob(c1)
      if (sealed) {
        expectKept(job2, job1, allPaths(job1))
      } else {
        expect(infos.join('\n')).toContain('the job did not pass')
        expectNewTime(job2, allPaths(job2), [job1.after])
      }
    },
    TIMEOUT
  )
})
