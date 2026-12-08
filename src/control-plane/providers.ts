import { ControlPlaneDb, booleanValue, isoNow, jsonValue, numberValue, optionalNumberValue, rowValue, textValue } from './db.ts';
import type { PgRow } from '../db/pool.ts';
import { assertExpectedRevision, ControlPlaneError, isDbConstraint, notFound, rethrowConstraint } from './errors.ts';
import { contentDigest, createId, putMarker } from './common.ts';
import { SecretStore, validateCredentialRef } from './secrets.ts';
import type { ExpectedRevision, Provider, ProviderInput, ProviderModel, ProviderModelInput, ProviderType } from './types.ts';
import { PROVIDER_TYPES } from './types.ts';
import { PGVECTOR_DIMENSIONS } from '../harness/memory/postgres-store.ts';

const SAFE_REQUEST_OPTIONS = new Set([
  'temperature', 'top_p', 'max_tokens', 'max_output_tokens', 'max_completion_tokens', 'presence_penalty', 'frequency_penalty', 'seed',
  'reasoning_effort', 'thinking', 'enable_thinking', 'thinking_budget', 'http_referer', 'x_openrouter_title', 'stream',
]);

function validateRequestOptions(options: Record<string, string | number | boolean>) {
  for (const [key, value] of Object.entries(options)) {
    if (!SAFE_REQUEST_OPTIONS.has(key)) throw new ControlPlaneError('invalid_configuration', 'Provider request options contain an unsupported or sensitive field.', 'request_options');
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw new ControlPlaneError('invalid_configuration', 'Provider request options contain an invalid value.', 'request_options');
    if (typeof value === 'string' && value.length > 1024) throw new ControlPlaneError('invalid_configuration', 'Provider request option is too long.', 'request_options');
    if (typeof value === 'number' && !Number.isFinite(value)) throw new ControlPlaneError('invalid_configuration', 'Provider request option must be finite.', 'request_options');
  }
}

function validateSafeHttpUrl(rawUrl: string, field: string, errorMessage: string) {
  try {
    const url = new URL(rawUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || [...url.searchParams.keys()].some(key => /(secret|token|password|authorization|api[_-]?key)/i.test(key))) {
      throw new Error('unsafe URL');
    }
  } catch {
    throw new ControlPlaneError('invalid_configuration', errorMessage, field);
  }
}

function normalizeEmbeddingConfig(input: Pick<ProviderInput, 'embeddingEnabled' | 'embeddingModel' | 'embeddingDimension' | 'embeddingBaseUrl'>) {
  const embeddingEnabled = Boolean(input.embeddingEnabled ?? false);
  const embeddingModel = input.embeddingModel === undefined || input.embeddingModel === null
    ? null
    : input.embeddingModel.trim() || null;
  const embeddingBaseUrl = input.embeddingBaseUrl === undefined || input.embeddingBaseUrl === null
    ? null
    : input.embeddingBaseUrl.trim() || null;
  if (embeddingBaseUrl !== null) {
    validateSafeHttpUrl(embeddingBaseUrl, 'embedding_base_url', 'Embedding base URL must be an absolute HTTP(S) URL without embedded credentials.');
  }
  let embeddingDimension: number | null = null;
  if (input.embeddingDimension !== undefined && input.embeddingDimension !== null) {
    if (!Number.isSafeInteger(input.embeddingDimension) || input.embeddingDimension !== PGVECTOR_DIMENSIONS) {
      throw new ControlPlaneError(
        'invalid_configuration',
        `Embedding dimension must be ${PGVECTOR_DIMENSIONS} to match the pgvector column.`,
        'embedding_dimension',
      );
    }
    embeddingDimension = input.embeddingDimension;
  }
  return { embeddingEnabled, embeddingModel, embeddingDimension, embeddingBaseUrl };
}

function providerFromRow(row: PgRow): Provider {
  return {
    id: textValue(row, 'id'),
    type: textValue(row, 'type') as ProviderType,
    displayName: textValue(row, 'display_name'),
    baseUrl: textValue(row, 'base_url'),
    credentialRef: rowValue(row, 'credential_ref') === null ? null : textValue(row, 'credential_ref'),
    requestOptions: jsonValue<Record<string, string | number | boolean>>(row, 'request_options_json', {}),
    embeddingEnabled: booleanValue(row, 'embedding_enabled'),
    embeddingModel: rowValue(row, 'embedding_model') === null || rowValue(row, 'embedding_model') === undefined ? null : textValue(row, 'embedding_model'),
    embeddingDimension: optionalNumberValue(row, 'embedding_dimension'),
    embeddingBaseUrl: rowValue(row, 'embedding_base_url') === null || rowValue(row, 'embedding_base_url') === undefined ? null : textValue(row, 'embedding_base_url'),
    enabled: booleanValue(row, 'enabled'),
    revision: numberValue(row, 'revision'),
    createdAt: textValue(row, 'created_at'),
    updatedAt: textValue(row, 'updated_at'),
  };
}

function modelFromRow(row: PgRow): ProviderModel {
  return {
    id: textValue(row, 'id'),
    providerId: textValue(row, 'provider_id'),
    modelIdentifier: textValue(row, 'model_identifier'),
    displayName: textValue(row, 'display_name'),
    enabled: booleanValue(row, 'enabled'),
    revision: numberValue(row, 'revision'),
    createdAt: textValue(row, 'created_at'),
    updatedAt: textValue(row, 'updated_at'),
  };
}

function validateProviderInput(input: ProviderInput) {
  if (!PROVIDER_TYPES.includes(input.type)) throw new ControlPlaneError('invalid_configuration', `Unsupported provider type: ${input.type}`, 'type');
  validateSafeHttpUrl(input.baseUrl, 'base_url', 'Provider base URL must be an absolute HTTP(S) URL without embedded credentials.');
  validateCredentialRef(input.credentialRef);
  validateRequestOptions(input.requestOptions ?? {});
  return normalizeEmbeddingConfig(input);
}

export async function getProvider(db: ControlPlaneDb, id: string) {
  return db.data.getProvider(id);
}

export async function requireProvider(db: ControlPlaneDb, id: string) {
  const provider = await getProvider(db, id);
  if (!provider) notFound('Provider', id);
  return provider;
}

export async function listProviders(db: ControlPlaneDb) {
  return db.data.listProviders();
}

export async function createProvider(db: ControlPlaneDb, input: ProviderInput) {
  const embedding = validateProviderInput(input);
  const now = isoNow();
  const provider: Provider = {
    id: createId(),
    type: input.type,
    displayName: input.displayName.trim() || input.type,
    baseUrl: input.baseUrl.trim(),
    credentialRef: input.credentialRef ?? null,
    requestOptions: input.requestOptions ?? {},
    ...embedding,
    enabled: input.enabled ?? true,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  await db.data.insertProvider(provider);
  return provider;
}

export type ProviderUpdatePatch = Partial<
  Pick<
    ProviderInput,
    'type' | 'displayName' | 'baseUrl' | 'credentialRef' | 'requestOptions' | 'embeddingEnabled' | 'embeddingModel' | 'embeddingDimension' | 'embeddingBaseUrl' | 'enabled'
  >
>;

export async function updateProvider(db: ControlPlaneDb, id: string, patch: ProviderUpdatePatch, options: ExpectedRevision = {}) {
  return db.transaction(async transaction => {
    const current = await transaction.data.getProvider(id);
    if (!current) notFound('Provider', id);
    assertExpectedRevision(current.revision, options.expectedRevision, 'Provider');
    const nextInput: ProviderInput = {
      type: patch.type ?? current.type,
      displayName: patch.displayName?.trim() || current.displayName,
      baseUrl: patch.baseUrl?.trim() || current.baseUrl,
      credentialRef: patch.credentialRef === undefined ? current.credentialRef : patch.credentialRef,
      requestOptions: patch.requestOptions ?? current.requestOptions,
      embeddingEnabled: patch.embeddingEnabled === undefined ? current.embeddingEnabled : patch.embeddingEnabled,
      embeddingModel: patch.embeddingModel === undefined ? current.embeddingModel : patch.embeddingModel,
      embeddingDimension: patch.embeddingDimension === undefined ? current.embeddingDimension : patch.embeddingDimension,
      embeddingBaseUrl: patch.embeddingBaseUrl === undefined ? current.embeddingBaseUrl : patch.embeddingBaseUrl,
      enabled: patch.enabled ?? current.enabled,
    };
    const embedding = validateProviderInput(nextInput);
    const updatedAt = isoNow();
    const updated = await transaction.data.updateProvider(id, {
      type: nextInput.type,
      displayName: nextInput.displayName,
      baseUrl: nextInput.baseUrl,
      credentialRef: nextInput.credentialRef ?? null,
      requestOptions: nextInput.requestOptions ?? {},
      ...embedding,
      enabled: nextInput.enabled ?? true,
    }, updatedAt);
    await transaction.data.updateMarkersByResourceId(id, nextInput.enabled ? 'override' : 'disabled', updatedAt, true);
    if (!updated) notFound('Provider', id);
    return updated;
  });
}

export async function deleteProvider(db: ControlPlaneDb, id: string, options: ExpectedRevision = {}) {
  return db.transaction(async transaction => {
    const current = await transaction.data.getProvider(id);
    if (!current) notFound('Provider', id);
    assertExpectedRevision(current.revision, options.expectedRevision, 'Provider');
    const refs = await transaction.data.countProviderRefs(id);
    if (refs > 0) throw new ControlPlaneError('referenced_resource', `Provider is still referenced: ${id}`);
    try {
      await transaction.data.deleteProvider(id);
    } catch (error) {
      if (isDbConstraint(error)) rethrowConstraint(error, `Provider is still referenced: ${id}`);
      throw error;
    }
    await transaction.data.updateMarkersByResourceId(id, 'tombstone', isoNow(), false);
    return true;
  });
}

export async function listProviderModels(db: ControlPlaneDb, providerId: string) {
  await requireProvider(db, providerId);
  return db.data.listProviderModels(providerId);
}

export async function getProviderModel(db: ControlPlaneDb, id: string) {
  return db.data.getProviderModel(id);
}

export async function requireProviderModel(db: ControlPlaneDb, id: string) {
  const model = await getProviderModel(db, id);
  if (!model) notFound('Provider model', id);
  return model;
}

export async function createProviderModel(db: ControlPlaneDb, input: ProviderModelInput) {
  await requireProvider(db, input.providerId);
  const identifier = input.modelIdentifier.trim();
  if (!identifier) throw new ControlPlaneError('invalid_configuration', 'Model identifier cannot be empty.', 'model_identifier');
  const now = isoNow();
  const model: ProviderModel = {
    id: createId(),
    providerId: input.providerId,
    modelIdentifier: identifier,
    displayName: input.displayName?.trim() || identifier,
    enabled: input.enabled ?? true,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await db.data.insertProviderModel(model);
  } catch (error) {
    if (isDbConstraint(error)) throw new ControlPlaneError('slug_conflict', `Model identifier already exists for provider: ${identifier}`, 'model_identifier');
    throw error;
  }
  return model;
}

export async function updateProviderModel(db: ControlPlaneDb, id: string, patch: Partial<Pick<ProviderModelInput, 'modelIdentifier' | 'displayName' | 'enabled'>>, options: ExpectedRevision = {}) {
  return db.transaction(async transaction => {
    const current = await transaction.data.getProviderModel(id);
    if (!current) notFound('Provider model', id);
    assertExpectedRevision(current.revision, options.expectedRevision, 'Provider model');
    const identifier = patch.modelIdentifier?.trim() || current.modelIdentifier;
    if (!identifier) throw new ControlPlaneError('invalid_configuration', 'Model identifier cannot be empty.', 'model_identifier');
    const updatedAt = isoNow();
    const enabled = patch.enabled ?? current.enabled;
    let updated: ProviderModel | undefined;
    try {
      updated = await transaction.data.updateProviderModel(id, {
        modelIdentifier: identifier,
        displayName: patch.displayName?.trim() || current.displayName,
        enabled,
      }, updatedAt);
    } catch (error) {
      if (isDbConstraint(error)) throw new ControlPlaneError('slug_conflict', `Model identifier already exists for provider: ${identifier}`, 'model_identifier');
      throw error;
    }
    const existingMarker = await transaction.data.findMarker(null, `model:zhipu:${current.modelIdentifier}`);
    await transaction.data.updateMarkersByResourceId(
      id,
      identifier === current.modelIdentifier ? (enabled ? 'override' : 'disabled') : 'tombstone',
      updatedAt,
      true,
    );
    if (identifier !== current.modelIdentifier && existingMarker?.resourceId === id) {
      await putMarker(transaction, {
        repositoryId: null,
        seedKey: `model:zhipu:${identifier}`,
        resourceKind: 'provider_model',
        resourceId: id,
        sourceDigest: contentDigest(identifier),
        sourceRevision: current.revision + 1,
        state: enabled ? 'override' : 'disabled',
      });
    }
    return updated!;
  });
}

export async function deleteProviderModel(db: ControlPlaneDb, id: string, options: ExpectedRevision = {}) {
  return db.transaction(async transaction => {
    const current = await transaction.data.getProviderModel(id);
    if (!current) notFound('Provider model', id);
    assertExpectedRevision(current.revision, options.expectedRevision, 'Provider model');
    const refs = await transaction.data.countProviderModelRefs(id);
    if (refs > 0) throw new ControlPlaneError('referenced_resource', `Provider model is still bound: ${id}`);
    try {
      await transaction.data.deleteProviderModel(id);
    } catch (error) {
      if (isDbConstraint(error)) rethrowConstraint(error, `Provider model is still referenced: ${id}`);
      throw error;
    }
    await transaction.data.updateMarkersByResourceId(id, 'tombstone', isoNow(), false);
    return true;
  });
}

export async function setProviderCredential(db: ControlPlaneDb, runtimeHome: string, providerId: string, secret: string, options: ExpectedRevision = {}) {
  const provider = await requireProvider(db, providerId);
  assertExpectedRevision(provider.revision, options.expectedRevision, 'Provider');
  const secrets = new SecretStore(runtimeHome);
  // Filesystem first, DB second: a failed DB commit leaves an unused file or the
  // old stable reference, never a committed reference to a missing file.
  const credentialRef = await secrets.writeProviderSecret(providerId, secret);
  return updateProvider(db, providerId, { credentialRef }, { expectedRevision: provider.revision });
}

export async function deleteProviderCredential(db: ControlPlaneDb, runtimeHome: string, providerId: string, options: ExpectedRevision = {}) {
  const provider = await requireProvider(db, providerId);
  const updated = await updateProvider(db, providerId, { credentialRef: null }, options.expectedRevision === undefined ? {} : options);
  if (provider.credentialRef?.startsWith('slot:provider/')) await new SecretStore(runtimeHome).deleteProviderSecret(providerId);
  return updated;
}

export { providerFromRow, modelFromRow };
