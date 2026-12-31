#!/usr/bin/env node
/**
 * Runs real Java programs on a running Hafa Code site, in Chromium and WebKit. Nothing is
 * submitted or shared; each program opens as a local project from a starter link.
 *
 *   node scripts/check-java.mjs https://code.shimizu-technology.com [part of a program name]
 *
 * Not part of CI: CheerpJ comes from its maker's server, and their outage must not stop a build.
 */
import { chromium, webkit } from '@playwright/test'
import { buildStarterLink } from '../src/lib/starterLinks.ts'

const origin = new URL(process.argv[2] ?? 'https://code.shimizu-technology.com').origin
const main = (body, imports = '') => `${imports}public class Main {\n  public static void main(String[] args) {\n    ${body}\n  }\n}\n`

/** `fails` is a run that should end in an error. CheerpJ gives no line numbers for runtime exceptions. */
const only = process.argv[3]
const PROGRAMS = [
  { name: 'hello world', files: { 'Main.java': main('System.out.println("Hafa adai " + System.getProperty("java.version"));') }, expect: ['Hafa adai 1.8'] },
  { name: 'helper class', files: { 'Main.java': main('System.out.println(new Boat("Malesso").route());'), 'Boat.java': 'class Boat {\n  private final String to;\n  Boat(String to) { this.to = to; }\n  String route() { return "Sail to " + to; }\n}\n' }, expect: ['Sail to Malesso'] },
  { name: 'Scanner input', files: { 'Main.java': main('Scanner in = new Scanner(System.in);\n    int miles = in.nextInt();\n    System.out.println("Double: " + miles * 2);', 'import java.util.Scanner;\n') }, input: '21', expect: ['Double: 42'] },
  { name: 'compile error', files: { 'Main.java': main('int miles = 4;\n    String name = miles;') }, fails: true, expect: ['Main.java:4:', 'incompatible types'] },
  { name: 'runtime exception', files: { 'Main.java': main('int[] legs = new int[2];\n    System.out.println(legs[5]);') }, fails: true, expect: ['java.lang.ArrayIndexOutOfBoundsException'] },
  { name: 'endless loop', files: { 'Main.java': main('int n = 0;\n    System.out.println("Going");\n    while (true) { n++; }') }, stop: true, expect: ['Going', 'Execution stopped.'] },
].filter(({ name }) => !only || name.includes(only))

async function runOnce(page, program) {
  const output = page.locator('.output-panel')
  const startedAt = Date.now()
  await output.locator('.runner-header button', { hasText: /^\s*(Run Java|Run again|Try again)\s*$/ }).click()
  if (program.input) {
    await page.getByRole('textbox', { name: 'Program input' }).fill(program.input, { timeout: 120_000 })
    await page.getByRole('button', { name: 'Submit program input' }).click()
  }
  if (program.stop) {
    await output.locator('.terminal', { hasText: 'Going' }).waitFor({ timeout: 120_000 })
    await output.getByRole('button', { name: 'Stop' }).click()
  }
  const wanted = program.stop ? 'stopped' : program.fails ? 'error' : 'success'
  await page.waitForFunction((statuses) => statuses.includes(document.querySelector('.output-panel')?.getAttribute('data-run-status') ?? ''), ['success', 'error', 'timeout', 'stopped'], { timeout: 130_000 })
  const status = await output.getAttribute('data-run-status')
  const text = await output.locator('.terminal').innerText()
  const missing = program.expect.filter((part) => !text.includes(part))
  const passed = status === wanted && missing.length === 0
  return { passed, seconds: (Date.now() - startedAt) / 1000, detail: passed ? '' : ` ${status}; missing ${JSON.stringify(missing)}\n${text}` }
}

const hosts = new Set()
let failures = 0
const report = (name, { passed, seconds, detail }) => {
  if (!passed) failures += 1
  console.log(`${passed ? 'ok  ' : 'FAIL'} ${name} ${seconds.toFixed(1)}s${detail}`)
}

async function checkEngine(engine) {
  const browser = await engine.launch(engine === chromium ? { channel: 'chromium' } : {})
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await context.route(/posthog/, (route) => route.abort())
  let compilerRequests = 0
  context.on('request', (request) => {
    const url = new URL(request.url())
    if (url.protocol.startsWith('http') && url.origin !== origin) hosts.add(url.host)
    if (url.origin === origin && url.pathname.endsWith('.jar')) compilerRequests += 1
  })
  const check = async (program) => {
    const page = await context.newPage()
    try {
      const { url } = buildStarterLink({
        baseUrl: origin, title: program.name, kind: 'java', starterKey: `java-check:${program.name.replace(/\W+/g, '-').toLowerCase()}`, entryPath: 'Main.java',
        files: Object.entries(program.files).map(([path, content]) => ({ path, content, language: 'java' })),
      })
      await page.goto(url)
      for (const round of ['fresh', 'again']) report(`${engine.name()} ${program.name} (${round})`, await runOnce(page, program))
    } catch (error) {
      report(`${engine.name()} ${program.name}`, { passed: false, seconds: 0, detail: ` ${error.message}` })
    } finally {
      await page.close()
    }
  }
  // The first program runs alone, so the rest use the compiler it saved.
  await check(PROGRAMS[0])
  await Promise.all(PROGRAMS.slice(1).map(check))
  console.log(`     ${engine.name()} asked for the compiler ${compilerRequests} times`)
  await browser.close()
}

await Promise.all([chromium, webkit].map(checkEngine))
console.log(`Other sites contacted: ${[...hosts].sort().join(', ') || 'none'}`)
process.exit(failures ? 1 : 0)
