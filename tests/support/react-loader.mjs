/**
 * Test-only Node loader: map React and host UI primitive peer imports to local stubs.
 *
 * Imported via node:module.register() from tests/ui/ui-runtime.spec.mjs.
 * It never affects production/build output.
 */
const stubUrl = new URL('./react-runtime.mjs', import.meta.url).href
const primitivesStubUrl = new URL('./dsh-primitives-stub.mjs', import.meta.url).href

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'react' || specifier === 'react/jsx-runtime') {
    return { shortCircuit: true, url: stubUrl }
  }
  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {
    return { shortCircuit: true, url: primitivesStubUrl }
  }
  return nextResolve(specifier, context)
}
