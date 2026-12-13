/// <reference types="vite/client" />

declare module '*.nedw?url' {
  const src: string;
  export default src;
}

declare module '*.wgsl?raw' {
  const src: string;
  export default src;
}
