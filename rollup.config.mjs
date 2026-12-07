// 配布物をまとめる。実行時の依存はないので、プラグインは使わない。
export default [
  {
    input: 'src/index.js',
    output: [
      { file: 'dist/s-link.mjs', format: 'es' },
      { file: 'dist/s-link.js', format: 'iife', name: 'SLinkJS' },
    ],
  },
  {
    input: 'src/simulator/index.js',
    output: [{ file: 'dist/s-link-simulator.mjs', format: 'es' }],
  },
];
