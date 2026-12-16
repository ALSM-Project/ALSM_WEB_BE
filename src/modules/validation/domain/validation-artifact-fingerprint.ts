import { createHash } from 'node:crypto';

/** The storage adapter creates a new immutable reference for every write. */
export function validationArtifactFingerprint(artifact: {
  inputReference?: string | null;
  resultReference?: string | null;
  toolVersion?: string | null;
}): string {
  return createHash('sha256').update(JSON.stringify([
    artifact.inputReference, artifact.resultReference, artifact.toolVersion,
  ])).digest('hex');
}
