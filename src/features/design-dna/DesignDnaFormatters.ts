export function formatReviewBadge(status: string): { label: string; className: string } {
  if (status === 'approved' || status === 'verified') {
    return {
      label: 'Onaylandı',
      className: 'bg-[#E6F4F1] text-[#004F51] border border-[#99D5CF]',
    };
  }
  if (status === 'rejected') {
    return {
      label: 'Reddedildi',
      className: 'bg-[#FEE2E2] text-[#991B1B] border border-[#FCA5A5]',
    };
  }
  if (status === 'sample-only' || status === 'sample') {
    return {
      label: 'Örnek Veri',
      className: 'bg-[#F5EFE6] text-[#57534E] border border-[#E7E2D8]',
    };
  }
  return {
    label: 'İnceleme Bekliyor',
    className: 'bg-[#FFEDD5] text-[#9A3412] border border-[#FDBA74]',
  };
}

export function formatDriftClassification(
  classification: 'identical' | 'compatible-evolution' | 'breaking-redesign'
): string {
  if (classification === 'identical') return 'Özdeş Dönem';
  if (classification === 'compatible-evolution') return 'Uyumlu Evrim';
  return 'Kırıcı Yeniden Tasarım';
}
