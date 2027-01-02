/**
 * `scripts/build.mts` compiles each stylesheet to `dist/react/*.css.js` with
 * its source text as the default export, so a stylesheet import is a string.
 */
declare module '*.css' {
  const text: string
  export default text
}
