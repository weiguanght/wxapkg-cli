import fs from 'node:fs'
import path from 'node:path'
import { assertOutputFile } from './outputPaths'
import { normalizeWxapkgPath } from './wxapkgArchive'

type AppConfig = {
  pages?: string[]
  subPackages?: Array<{ root: string; pages?: string[] }>
}

function normalizeProjectPath(value: string): string {
  return value
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\.(js|json|wxml|wxss)$/, '')
}

function addProjectPath(paths: Set<string>, value: string): string | undefined {
  try {
    const safe = normalizeWxapkgPath(value)
    if (paths.has(safe)) return
    paths.add(safe)
    return safe
  } catch {
    return
  }
}

function addReferencedComponents(root: string, pagePath: string, paths: Set<string>): void {
  const jsonPath = path.join(root, `${pagePath}.json`)
  if (!fs.existsSync(jsonPath)) return
  let config: { usingComponents?: Record<string, string> }
  try {
    assertOutputFile(root, jsonPath)
    config = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
  } catch {
    return
  }
  for (const component of Object.values(config?.usingComponents || {})) {
    if (typeof component !== 'string' || !component || component.startsWith('plugin://')) continue
    const componentPath = normalizeProjectPath(component)
    const resolved = componentPath.startsWith('.')
      ? normalizeProjectPath(path.posix.join(path.posix.dirname(pagePath), componentPath))
      : componentPath
    const safe = addProjectPath(paths, resolved)
    if (safe) addReferencedComponents(root, safe, paths)
  }
}

/** Create only missing project files referenced by app.json. */
export function generateMissingProjectFiles(root: string): number {
  const appPath = path.join(root, 'app.json')
  if (!fs.existsSync(appPath)) return 0
  let app: AppConfig
  try {
    assertOutputFile(root, appPath)
    app = JSON.parse(fs.readFileSync(appPath, 'utf8'))
  } catch {
    return 0
  }

  const pages = new Set<string>()
  for (const page of Array.isArray(app?.pages) ? app.pages : []) {
    if (typeof page === 'string') addProjectPath(pages, normalizeProjectPath(page))
  }
  for (const subPackage of Array.isArray(app?.subPackages) ? app.subPackages : []) {
    const packageRoot = normalizeProjectPath(typeof subPackage?.root === 'string' ? subPackage.root : '')
    for (const page of Array.isArray(subPackage?.pages) ? subPackage.pages : []) {
      if (typeof page === 'string') addProjectPath(pages, normalizeProjectPath(path.posix.join(packageRoot, page)))
    }
  }
  for (const page of [...pages]) addReferencedComponents(root, page, pages)

  let created = 0
  for (const projectPath of pages) {
    const jsonPath = path.join(root, `${projectPath}.json`)
    const jsPath = path.join(root, `${projectPath}.js`)
    const wxmlPath = path.join(root, `${projectPath}.wxml`)
    const wxssPath = path.join(root, `${projectPath}.wxss`)
    const isComponent = projectPath.includes('/components/') || projectPath.startsWith('components/')
    const files: Array<[string, string]> = [
      [jsonPath, isComponent ? '{\n  "component": true\n}\n' : '{}\n'],
      [jsPath, isComponent ? 'Component({})\n' : 'Page({ data: {} })\n'],
      [wxmlPath, '<view />\n'],
      [wxssPath, '/* source file was not present in the package */\n'],
    ]
    for (const [filePath, content] of files) {
      if (fs.existsSync(filePath)) continue
      assertOutputFile(root, filePath)
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, content, { encoding: 'utf8', flag: 'wx' })
      created++
    }
  }
  return created
}
