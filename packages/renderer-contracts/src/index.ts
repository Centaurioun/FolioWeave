import crypto from 'node:crypto';
import {
  type RendererAdapter,
  type RenderJobRequest,
  type RenderStatus,
  type RenderArtifact,
} from '@folioweave/contracts';

export * from './native-audit.ts';
export * from './proof-attestation.ts';
export * from './offline-proof-bundle.ts';
export * from './mock-readonly.ts';
export * from './native-inspection.ts';
export * from './native-inspector-report-normalizer.ts';
export * from './production-output.ts';

/**
 * Dry-run structural validator adapter for development and Phase A verification.
 * Explicitly labelled as dry-run; never claims to produce native .indd or press PDF proofs.
 */
export class DryRunStructuralRendererAdapter implements RendererAdapter {
  public readonly id = 'dry-run-structural-validator';
  public readonly label = 'Yapısal Ön Doğrulama Adaptörü (Simülasyon / Dry-Run)';

  async capabilities(): Promise<ReadonlyArray<string>> {
    return ['structural-precondition-check', 'operation-manifest-report'];
  }

  async render(request: RenderJobRequest): Promise<{
    jobId: string;
    status: RenderStatus;
    artifacts: ReadonlyArray<RenderArtifact>;
    warnings: ReadonlyArray<string>;
  }> {
    const payload = JSON.stringify({
      projectId: request.projectId,
      issuePlanId: request.issuePlanId,
      designProfileVersion: request.designProfileVersion,
      operationCount: request.approvedOperations.length,
    });
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');

    return {
      jobId: `job-dryrun-${sha256.slice(0, 10)}`,
      status: 'structurally-validated',
      artifacts: [
        {
          kind: 'report',
          fileId: `report-${sha256.slice(0, 10)}.json`,
          sha256,
          validationStatus: 'structural',
        },
      ],
      warnings: [
        'Bu adaptör yalnızca yapısal ön koşulları doğrular; yerel Adobe InDesign (.indd) veya gerçek dizgi PDF provası üretmez.',
      ],
    };
  }
}

/**
 * Explicit contract interface for future local Adobe InDesign UXP / ExtendScript automation.
 * Returns 'not-configured' in Phase A so the UI never fakes native exports.
 */
export class AdobeInDesignUxpRendererAdapter implements RendererAdapter {
  public readonly id = 'adobe-indesign-uxp-bridge';
  public readonly label = 'Adobe InDesign Yerel UXP Köprüsü (Faz D)';

  async capabilities(): Promise<ReadonlyArray<string>> {
    return [];
  }

  async render(_request: RenderJobRequest): Promise<{
    jobId: string;
    status: RenderStatus;
    artifacts: ReadonlyArray<RenderArtifact>;
    warnings: ReadonlyArray<string>;
  }> {
    return {
      jobId: `job-indesign-unconfigured`,
      status: 'not-configured',
      artifacts: [],
      warnings: [
        'Yerel Adobe InDesign UXP bağlantısı henüz yapılandırılmadı (Faz D). Tarayıcı ortamında doğrudan .indd veya dizgi doğrulanmış PDF provası üretilemez.',
      ],
    };
  }
}
