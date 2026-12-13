import { createHash } from 'node:crypto'
import { canonicalGroupDoc } from '../core/organize-canonical.js'
import { emptyDoc } from '../shared/model.js'
import { DEFAULT_PROFILE_ID } from './constants.js'
import { captureManagedStorageRead } from './managed-storage-fence.js'

export const organizeFailure = (status, code, details) => Object.assign(new Error(code), { status, code, ...details })
const unavailable = () => organizeFailure(409, 'organize-unavailable', { reason: 'profile-unavailable' })
const stale = (docRevision) => organizeFailure(409, 'organize-stale', { docRevision })
export const hashOrganizeValue = (value) => createHash('sha256').update(value, 'utf8').digest('hex')
export const organizeDocDigest = (doc) => hashOrganizeValue(canonicalGroupDoc(doc))

export const createOrganizeProfileReader = (manager) => {
  const captureRegistry = () => captureManagedStorageRead([manager.registryFilePath])
  const active = async () => {
    const state = await manager.peekRegistry()
    if (state.kind === 'missing') return { id: DEFAULT_PROFILE_ID, revision: 0 }
    if (state.kind !== 'ok') throw unavailable()
    const { activeId, revision, profiles } = state.registry
    if (!profiles.some(({ id, archivedAt }) => id === activeId && archivedAt === null)) throw unavailable()
    return { id: activeId, revision }
  }
  const authorize = async (requestedId) => {
    const registryFresh = captureRegistry()
    const identity = await active()
    if (requestedId !== undefined && identity.id !== requestedId) throw stale()
    const verifyRegistry = () => { if (!registryFresh()) throw stale() }
    const recheckRegistry = async () => {
      verifyRegistry()
      const current = await active()
      verifyRegistry()
      if (current.id !== identity.id || current.revision !== identity.revision) throw stale()
      return verifyRegistry
    }
    verifyRegistry()
    return { profileId: identity.id, verifyRegistry, recheckRegistry }
  }
  const read = async (requestedId) => {
    const authority = await authorize(requestedId)
    const { profileId, verifyRegistry, recheckRegistry } = authority
    const path = manager.pathFor?.(profileId) ?? manager.defaultFilePath
    const documentFresh = captureManagedStorageRead([path])
    const verify = () => {
      verifyRegistry()
      if (!documentFresh()) throw stale()
    }
    const peek = await manager.peekFor(profileId)
    verify()
    const doc = peek.kind === 'ok' ? peek.doc : peek.kind === 'missing' && profileId === DEFAULT_PROFILE_ID ? emptyDoc() : null
    if (doc === null || !Number.isSafeInteger(doc.revision) || doc.revision < 0) throw unavailable()
    await recheckRegistry()
    verify()
    return { ...authority, doc, revision: doc.revision, verify }
  }
  return { read, authorize }
}
