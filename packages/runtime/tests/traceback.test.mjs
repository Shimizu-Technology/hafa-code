import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { cleanPythonTraceback, locateError, PYTHON_PROJECT_ROOT } from '../dist/traceback.js'

describe('traceback: cleanPythonTraceback', () => {
  it('strips Pyodide internal frames and preserves project-relative paths and CPython 3.14 carets', () => {
    const raw = [
      'Traceback (most recent call last):',
      '  File "/lib/python314.zip/_pyodide/_base.py", line 500, in eval_code',
      '    exec(code)',
      '  File "/lib/python314.zip/runpy.py", line 287, in run_path',
      '    return _run_code(code, mod_globals)',
      `  File "${PYTHON_PROJECT_ROOT}/main.py", line 3, in <module>`,
      '    helper.divide(1, 0)',
      '    ~~~~~~~~~~~~~^^^^^^',
      `  File "${PYTHON_PROJECT_ROOT}/helper.py", line 2, in divide`,
      '    return a / b',
      '           ~~^~~',
      'ZeroDivisionError: division by zero',
    ].join('\n')

    const cleaned = cleanPythonTraceback(raw)
    assert.equal(cleaned.hiddenFrames, 2)
    assert.ok(!cleaned.text.includes('/lib/python314.zip'))
    assert.ok(cleaned.text.includes('File "main.py", line 3, in <module>'))
    assert.ok(cleaned.text.includes('File "helper.py", line 2, in divide'))
    assert.ok(cleaned.text.includes('~~^~~'))
    assert.ok(cleaned.text.includes('ZeroDivisionError: division by zero'))
  })

  it('returns tracebacks with no project frames unchanged', () => {
    const raw = 'RuntimeError: something internal'
    const cleaned = cleanPythonTraceback(raw)
    assert.equal(cleaned.hiddenFrames, 0)
    assert.equal(cleaned.text, raw)
  })
})

describe('traceback: locateError', () => {
  it('finds innermost Python error location across multiple files', () => {
    const tb = [
      'Traceback (most recent call last):',
      '  File "main.py", line 4, in <module>',
      '    boom()',
      '  File "src/helper.py", line 9, in boom',
      '    return 1 / 0',
      'ZeroDivisionError: division by zero',
    ].join('\n')

    assert.deepEqual(locateError('python', tb, ['main.py', 'src/helper.py']), {
      path: 'src/helper.py',
      line: 9,
    })
  })

  it('finds innermost Ruby error and syntax error locations', () => {
    const runtimeTb = [
      "src/helper.rb:7:in 'Object#boom': bad value (RuntimeError)",
      "\tfrom main.rb:2:in '<main>'",
    ].join('\n')
    assert.deepEqual(locateError('ruby', runtimeTb, ['main.rb', 'src/helper.rb']), {
      path: 'src/helper.rb',
      line: 7,
    })

    const syntaxTb = '/csg/project/main.rb:4: syntax error, unexpected end-of-input'
    assert.deepEqual(locateError('ruby', syntaxTb, ['main.rb']), {
      path: 'main.rb',
      line: 4,
    })

    const prefixedSyntaxTb = 'SyntaxError: main.rb:2: syntax error, unexpected end-of-input'
    assert.deepEqual(locateError('ruby', prefixedSyntaxTb, ['main.rb']), {
      path: 'main.rb',
      line: 2,
    })

    // Interactive Ruby vm.evalAsync syntax error embeds learner file:line after `:in 'Binding#eval': `
    const interactiveSyntaxTb =
      "eval_async:59:in 'Binding#eval': main.rb:3: syntax error, unexpected end-of-input (SyntaxError)"
    assert.deepEqual(locateError('ruby', interactiveSyntaxTb, ['main.rb']), {
      path: 'main.rb',
      line: 3,
    })

    // When projectPaths are given, internal frames are never returned as a fallback
    assert.equal(locateError('ruby', "eval_async:59:in 'eval': internal error", ['main.rb']), undefined)
  })

  it('finds JavaScript stack trace and syntax error locations', () => {
    const stack = [
      'ReferenceError: missing is not defined',
      '    at calc (src/math.js:6:12)',
      '    at main.js:3:1',
    ].join('\n')
    assert.deepEqual(locateError('javascript', stack, ['main.js', 'src/math.js']), {
      path: 'src/math.js',
      line: 6,
    })

    const missingModuleStack = [
      'Error: Cannot find module missing.js',
      '    at __hafa_require__ (<hafa-bundle>:32)',
      '    at <anonymous> (main.js:1)',
    ].join('\n')
    assert.deepEqual(locateError('javascript', missingModuleStack, ['main.js']), {
      path: 'main.js',
      line: 1,
    })

    const syntax = 'SyntaxError: Unexpected token (src/broken.js:5:8)'
    assert.deepEqual(locateError('javascript', syntax, ['main.js', 'src/broken.js']), {
      path: 'src/broken.js',
      line: 5,
    })

    // Filenames containing parentheses (CR #11)
    const parenStack = 'ReferenceError: x is not defined\n    at boom (my(main).js:3:2)'
    assert.deepEqual(locateError('javascript', parenStack, ['my(main).js']), {
      path: 'my(main).js',
      line: 3,
    })
    const parenSyntax = 'SyntaxError: Unexpected token (my(main).js:4:1)'
    assert.deepEqual(locateError('javascript', parenSyntax, ['my(main).js']), {
      path: 'my(main).js',
      line: 4,
    })

    // Filenames containing colons (CR 5123136022)
    const colonStack = 'ReferenceError: x is not defined\n    at boom (lesson:one.js:3:2)'
    assert.deepEqual(locateError('javascript', colonStack, ['lesson:one.js']), {
      path: 'lesson:one.js',
      line: 3,
    })
    const colonBare = 'ReferenceError: x is not defined\n    at lesson:one.js:7:4'
    assert.deepEqual(locateError('javascript', colonBare, ['lesson:one.js']), {
      path: 'lesson:one.js',
      line: 7,
    })
    const colonSyntax = 'SyntaxError: Unexpected token (lesson:one.js:4:1)'
    assert.deepEqual(locateError('javascript', colonSyntax, ['lesson:one.js']), {
      path: 'lesson:one.js',
      line: 4,
    })
  })
})
