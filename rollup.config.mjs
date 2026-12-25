// 配布物をまとめる。実行時の依存はないので、プラグインは使わない。
const banner = '/*! s-link.js | Apache-2.0 | https://www.apache.org/licenses/LICENSE-2.0 */';

export default [
  {
    input: 'src/s-link.js',
    output: [
      { file: 'dist/s-link.mjs', format: 'es', banner },
      { file: 'dist/s-link.js', format: 'iife', name: 'SLinkJS', banner },
    ],
  },
  {
    input: 'src/simulator/index.js',
    output: [{ file: 'dist/s-link-simulator.mjs', format: 'es', banner }],
  },
];
