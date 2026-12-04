export async function listModels() {
  return fetch('https://api.openbitfun.com/v1/models');
}
