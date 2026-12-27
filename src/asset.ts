// Vite fingerprints the main bundle. Public workers have stable filenames.
export function assetURL(file:string) {
  const version=document.documentElement.dataset.version
  return import.meta.env.BASE_URL+file+(version?'?v='+version:'')
}
