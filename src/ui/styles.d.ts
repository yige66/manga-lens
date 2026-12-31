/** esbuild's text loader and Vite's raw imports both return the CSS source. */
declare module "*.css?raw" {
  const source: string;
  export default source;
}
