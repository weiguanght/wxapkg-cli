import { parseSync, traverse } from '@babel/core'
import { posix } from 'node:path'
import { SaveAble, saveAble2String } from '@core/controller/SaveController'

// Some platform-generated plugin modules refer to ../@swc/runtime while
// the same package defines its compiler helpers at the application root.
// Restore only exact, present compiler helpers into the missing namespace;
// never guess application dependencies, execute source or replace files.
export function pluginHelperAliases(files: Map<string, SaveAble>): Map<string, SaveAble> {
  const aliases = new Map<string, SaveAble>()
  const pending = [...files.keys()].filter((name) => name.startsWith('__plugin__/') && name.endsWith('.js'))
  for (let i = 0; i < pending.length; i++) {
    const name = pending[i],
      content = files.get(name) ?? aliases.get(name),
      source = saveAble2String(content)
    if (!source || Buffer.byteLength(source) > 4 * 1024 * 1024) continue
    try {
      const ast = parseSync(source, { babelrc: false, configFile: false, sourceType: 'unambiguous' })
      traverse(ast, {
        CallExpression(path) {
          const { callee, arguments: args } = path.node
          if (callee.type !== 'Identifier' || callee.name !== 'require' || args[0]?.type !== 'StringLiteral') return
          const ref = args[0].value
          if (!ref.startsWith('./') && !ref.startsWith('../')) return
          const target = posix.normalize(posix.join(posix.dirname(name), ref))
          const match = target.match(/^__plugin__\/(?:wx[a-f\d]{16}\/)?(@(?:swc|babel)\/runtime\/[\w/.-]+)$/i)
          if (!match || match[1].split('/').some((part) => part === '.' || part === '..')) return
          const variants = ['', '.js', '/index.js']
          if (variants.some((suffix) => files.has(target + suffix) || aliases.has(target + suffix))) return
          const suffix = variants.find((s) => files.has(match[1] + s))
          if (suffix === undefined) return
          const destination = target + suffix
          aliases.set(destination, files.get(match[1] + suffix))
          pending.push(destination)
        },
      })
    } catch {
      // Invalid/unsupported source is not repaired speculatively.
    }
  }
  return aliases
}
