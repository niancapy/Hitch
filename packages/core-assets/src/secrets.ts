export interface SecretProvider {
  get(name: string): string | undefined
}

export function createMapSecretProvider(secrets: Record<string, string | undefined>): SecretProvider {
  return { get: name => Object.hasOwn(secrets, name) ? secrets[name] : undefined }
}

export function createEnvSecretProvider(env = process.env, prefix = 'HITCH_SECRET_'): SecretProvider {
  if (!prefix) throw new Error('Secret environment prefix is required')
  const provider = createMapSecretProvider(env)
  return { get: name => provider.get(prefix + name.toUpperCase()) }
}

const reference = /secret:\/\/([A-Za-z0-9_-]+)/g

export function findSecretRefs(value: string): string[] {
  return Array.from(value.matchAll(reference), match => match[1]!)
}

export function resolveSecretString(value: string, provider: SecretProvider) {
  const missing: string[] = []
  const resolved = value.replace(reference, (ref, name: string) => {
    const secret = provider.get(name)
    if (secret !== undefined) return secret
    missing.push(name)
    return ref
  })
  return { resolved, missing }
}
