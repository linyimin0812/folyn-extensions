import type { ExtensionModule } from 'folyn-extension-sdk';

// Trusted-tier host entry. curl 的全部 UI 都在工具弹窗里
// (contributes.tools → index.html，跑在隔离的 folyn-extension:// 源上，
// 宿主能力走 fetch-RPC)，宿主内联面板没有要挂的东西 —— 默认导出一个
// 合法的空 ExtensionModule 即可。
const module: ExtensionModule = {};

export default module;
