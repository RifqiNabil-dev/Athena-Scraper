import {
  formatIdeaStatusLabel,
  formatShortDate,
  getSafeExternalUrl,
  type AppIdeaDetail,
  type AppIdeaItem,
} from './api';

function isIdeaDetail(idea: AppIdeaDetail | AppIdeaItem): idea is AppIdeaDetail {
  return 'source_posts' in idea && Array.isArray(idea.source_posts);
}

function slugifyTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'app-idea';
}

function formatBlockquote(text: string): string {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
}

export function buildIdeaMarkdown(idea: AppIdeaDetail | AppIdeaItem): string {
  const categories =
    idea.categories && idea.categories.length > 0
      ? idea.categories.join(', ')
      : 'uncategorized';

  const lines: string[] = [
    `# ${idea.title}`,
    '',
    `- **Status:** ${formatIdeaStatusLabel(idea.status)}`,
    `- **Target User:** ${idea.target_user}`,
    `- **Rata-rata Urgensi:** ${idea.avg_urgency.toFixed(2)} / 5.00`,
    `- **Jumlah Bukti:** ${idea.evidence_count} kutipan`,
    `- **Kategori:** ${categories}`,
    `- **Diekspor dari:** Athena Scraper (${new Date().toISOString()})`,
    '',
    '## Problem Statement',
    '',
    idea.problem_statement,
    '',
    '## Proposed Solution',
    '',
    idea.proposed_solution,
    '',
  ];

  const sourcePosts = isIdeaDetail(idea) ? idea.source_posts : [];
  lines.push(`## Bukti Kutipan Komentar Asli (${sourcePosts.length} Post)`);
  lines.push('');

  if (sourcePosts.length === 0) {
    lines.push('_Belum ada kutipan raw_posts yang terhubung._');
    lines.push('');
  } else {
    sourcePosts.forEach((post, index) => {
      const sourceLabel = post.source === 'playstore' ? 'Play Store' : post.source;
      const ratingLabel =
        post.rating_or_score !== null && post.rating_or_score !== undefined
          ? post.source === 'playstore'
            ? `Rating ${post.rating_or_score}/5`
            : `Skor ${post.rating_or_score}`
          : 'Tanpa skor';
      const dateLabel = formatShortDate(post.posted_at);
      const safeUrl = getSafeExternalUrl(post.url);

      lines.push(`### ${index + 1}. Post #${post.id} (${sourceLabel} · ${ratingLabel} · ${dateLabel})`);
      lines.push('');
      lines.push(formatBlockquote(post.content));
      lines.push('');

      if (post.pain_points && post.pain_points.length > 0) {
        for (const pp of post.pain_points) {
          lines.push(
            `- **Pain Point (${pp.category}, urgensi ${pp.urgency_score}/5, WTP: ${pp.willingness_to_pay_signal}):** ${pp.problem_summary}`
          );
        }
        lines.push('');
      }

      if (safeUrl) {
        lines.push(`- **Sumber Asli:** [${safeUrl}](${safeUrl})`);
        lines.push('');
      }
    });
  }

  return lines.join('\n');
}

export function downloadIdeaMarkdown(idea: AppIdeaDetail | AppIdeaItem): string {
  const filename = `athena-idea-${idea.id}-${slugifyTitle(idea.title)}.md`;
  const markdown = buildIdeaMarkdown(idea);
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);

  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }

  return filename;
}
