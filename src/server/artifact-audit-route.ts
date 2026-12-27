import type { Express, Request } from 'express';

export interface ArtifactAuditRouteDeps {
  artifactStore: {
    audit: () => Promise<{
      orphanFileIds: string[];
      missingArtifactIds: string[];
      corruptArtifactIds: string[];
    }>;
  };
  localPairing: {
    enabled: boolean;
    authenticate: (cookieValue: string | undefined) => unknown;
  };
  getCookie: (req: Request, name: string) => string | undefined;
  now?: () => number;
}

export function registerArtifactAuditRoute(app: Express, deps: ArtifactAuditRouteDeps): void {
  // GET /api/artifacts/audit (read-only artifact integrity & orphan inspection)
  app.get('/api/artifacts/audit', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (deps.localPairing.enabled && !deps.localPairing.authenticate(deps.getCookie(req, 'folio_local_session'))) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    }
    try {
      const audit = await deps.artifactStore.audit();
      const totalIssues =
        audit.orphanFileIds.length +
        audit.missingArtifactIds.length +
        audit.corruptArtifactIds.length;
      return res.json({
        status: totalIssues === 0 ? 'clean' : 'issues-detected',
        auditedAt: new Date((deps.now ?? Date.now)()).toISOString(),
        readOnly: true,
        counts: {
          orphanFiles: audit.orphanFileIds.length,
          missingArtifacts: audit.missingArtifactIds.length,
          corruptArtifacts: audit.corruptArtifactIds.length,
          totalIssues,
        },
        orphanFileIds: audit.orphanFileIds,
        missingArtifactIds: audit.missingArtifactIds,
        corruptArtifactIds: audit.corruptArtifactIds,
        notice:
          'Canlı sunucu çalışırken devam eden yazma işlemleri geçici olarak yetim (.blob) dosya gibi görünebilir. Karantina veya temizleme öncesinde sunucuyu durdurup çevrimdışı CLI ile doğrulayın.',
      });
    } catch {
      return res.status(500).json({ error: 'ARTIFACT_AUDIT_FAILED' });
    }
  });
}
