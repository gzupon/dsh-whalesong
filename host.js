/**
 * DSH-FISH-MEMORY · 入口外壳
 *
 * 为什么要有这个文件：宿主热载会重新调用插件的 apply，但 Node 的 ESM 缓存
 * 按模块 URL 记账；同一个 index.js 改完再载入，拿到的还是缓存里的那份模块。
 * 把入口指向这里，再用带版本号的转发就能绕开缓存：
 *
 *   export * from './index.js?rev=N'
 *
 * 规矩：**改完 index.js（或它 import 的 lib）就把 rev 加一**，然后让插件重载。
 * 只改 client.js 不用动这里——那是浏览器侧，刷新页面即可。
 */
export * from './index.js?rev=10'
