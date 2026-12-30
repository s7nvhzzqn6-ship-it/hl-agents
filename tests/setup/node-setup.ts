// 所有 Node 侧 Vitest project 共享的全局 setup。
process.env.HL_TEST_MODE ??= "1";
// 测试进程内大量 HTTP/SSE/子进程，默认允许足够多的监听器，避免 Node 警告刷屏。
process.setMaxListeners?.(0);
