// 所有内置插件走与本地插件完全一致的 registerPlugin / setup(api) 路径（dogfooding）
import { pluginRuntime } from '../runtime'
import { registerCorePlugins } from './core'
import { registerTemplatesPlugin } from './templates'
import { registerOutlinePlugin } from './outline'
import { registerFocusPlugin } from './focus'

let registered = false

export function registerBuiltinPlugins(): void {
  if (registered) return
  registered = true
  // 使用全局作用域的 API，内置插件内部再各自 api.registerPlugin({...})
  const api = pluginRuntime.publicAPI
  registerCorePlugins(api)
  registerTemplatesPlugin(api)
  registerOutlinePlugin(api)
  registerFocusPlugin(api)
}
