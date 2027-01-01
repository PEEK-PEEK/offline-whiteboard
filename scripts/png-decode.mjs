// 兼容重导出：PNG 解码器已移至 tests/helpers/png-decode.mjs。
// 保留本文件是为了避免仓库外/旧脚本里 `./scripts/png-decode.mjs` 的引用断裂。
// tests/ 下的测试统一从 `./helpers/png-decode.mjs` 导入。
export * from '../tests/helpers/png-decode.mjs'
