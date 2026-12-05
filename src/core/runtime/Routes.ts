import path from 'node:path'
import fs from 'node:fs'
import { readPrivateJson } from '@utils/privateStore'

export function routePath(input: string) {
  const route = input.replace(/^\//, '')
  if (
    !route ||
    route.length > 2048 ||
    route.split('/').some((p) => !p || p === '.' || p === '..') ||
    /[\\\x00-\x1f?#]/.test(route)
  )
    throw new Error('Route must be a safe local page path without query or fragment')
  return route
}
export function staticRoutes(directory: string) {
  const file = ['app.json', 'game.json', 'app-config.json']
    .map((name) => path.resolve(directory, name))
    .find((file) => fs.existsSync(file))
  if (!file) throw new Error('No supported application configuration found')
  const config = readPrivateJson(file, undefined, 1024 * 1024)
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw new Error('Invalid application configuration')
  const routes = new Set<string>(),
    subpackages: string[] = []
  for (const page of config.pages || []) {
    if (typeof page !== 'string') throw new Error('Invalid page declaration')
    routes.add(routePath(page))
  }
  for (const sub of config.subPackages || config.subpackages || []) {
    const root = routePath(String(sub.root || '').replace(/\/$/, ''))
    subpackages.push(root)
    for (const page of sub.pages || []) {
      if (typeof page !== 'string') throw new Error('Invalid subpackage page declaration')
      routes.add(routePath(root + '/' + page))
    }
  }
  return {
    source: 'static-config',
    routes: [...routes],
    subpackages,
    runtimeChecked: false,
    note: 'Declared routes only; mini-games may have no page-routing model.',
  }
}
