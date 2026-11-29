import type { PageSpeedInsightsResponse, StackPack } from "./types.js";
import { renderScoreBar, getScoreRating } from "./formatters.js";
import { findWorkspaceMatches } from "./workspace-mapper.js";

export interface Recommendation {
  id: string;
  title: string;
  description: string;
  impact: 'high' | 'medium' | 'low';
  effort: 'low' | 'medium' | 'high';
  priority: number; // 1-100 score
  category: 'performance' | 'ux' | 'seo' | 'accessibility';
  potentialSavings?: string;
  howToFix: string[];
  moreInfo?: string;
  evidence?: string[];
  frameworkAdvice?: string[];
  sourceMatches?: string[];
}

export interface RecommendationReport {
  url: string;
  strategy: string;
  overallScore: number;
  recommendations: Recommendation[];
  quickWins: Recommendation[];
  summary: {
    totalRecommendations: number;
    highPriority: number;
    mediumPriority: number;
    lowPriority: number;
    estimatedImpact: string;
  };
}

export interface GenerateRecommendationsOptions {
  workspaceDir?: string;
}

export class PerformanceRecommendationsEngine {
  private readonly auditMappings = new Map<string, Partial<Recommendation>>([
    // Performance audits
    ['unused-css-rules', {
      title: '🎨 Remove unused CSS',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Use tools like PurgeCSS or UnCSS to remove unused styles',
        'Split CSS by page/component to reduce bundle size',
        'Use critical CSS for above-the-fold content',
        'Consider CSS-in-JS solutions for dynamic styling'
      ],
      moreInfo: 'Removing unused CSS can significantly reduce file sizes and improve loading times'
    }],
    ['unused-javascript', {
      title: '⚡ Remove unused JavaScript',
      impact: 'high',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Use tree-shaking with modern bundlers (Webpack, Rollup, Vite)',
        'Split code by routes/pages using dynamic imports',
        'Remove dead code and unused libraries',
        'Use bundle analyzers to identify large unused dependencies'
      ],
      moreInfo: 'JavaScript is the most expensive resource - removing unused code has immediate impact'
    }],
    ['render-blocking-resources', {
      title: '🚫 Eliminate render-blocking resources',
      impact: 'high',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Inline critical CSS in <head>',
        'Load non-critical CSS asynchronously with rel="preload"',
        'Defer non-critical JavaScript',
        'Use resource hints like dns-prefetch and preconnect'
      ],
      moreInfo: 'Render-blocking resources delay First Contentful Paint'
    }],
    ['unminified-css', {
      title: '🗜️ Minify CSS',
      impact: 'low',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Use CSS minification tools (cssnano, clean-css)',
        'Enable minification in your build process',
        'Configure your bundler to minify CSS in production',
        'Use automated deployment pipelines with minification'
      ],
      moreInfo: 'CSS minification is a quick win with automated tools'
    }],
    ['unminified-javascript', {
      title: '🗜️ Minify JavaScript',
      impact: 'medium',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Use JavaScript minification (Terser, UglifyJS)',
        'Enable minification in production builds',
        'Configure bundlers for automatic minification',
        'Use modern compression techniques'
      ],
      moreInfo: 'JavaScript minification reduces file sizes and parsing time'
    }],
    ['efficiently-encode-images', {
      title: '🖼️ Use efficient image formats',
      impact: 'high',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Convert images to WebP/AVIF formats',
        'Use responsive images with srcset',
        'Implement lazy loading for images',
        'Optimize image dimensions for actual display size'
      ],
      moreInfo: 'Modern image formats can reduce file sizes by 25-50%'
    }],
    ['uses-text-compression', {
      title: '📦 Enable text compression',
      impact: 'high',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Enable Gzip/Brotli compression on your server',
        'Configure CDN compression settings',
        'Ensure HTML, CSS, JS, and JSON are compressed',
        'Use compression middleware in your application'
      ],
      moreInfo: 'Text compression can reduce file sizes by 60-80%'
    }],
    ['uses-responsive-images', {
      title: '📱 Use responsive images',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Implement srcset attribute for different screen sizes',
        'Use picture element for art direction',
        'Generate multiple image sizes in build process',
        'Consider using image CDN services'
      ],
      moreInfo: 'Responsive images prevent loading oversized images on small screens'
    }],
    ['offscreen-images', {
      title: '👁️ Defer offscreen images',
      impact: 'medium',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Implement native lazy loading with loading="lazy"',
        'Use Intersection Observer API for custom lazy loading',
        'Prioritize above-the-fold images',
        'Consider progressive image loading'
      ],
      moreInfo: 'Lazy loading images improves initial page load time'
    }],
    // Expanded Lighthouse 12/13 performance & diagnostic audits
    ['server-response-time', {
      title: '⏱️ Reduce initial server response time (TTFB)',
      impact: 'high',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Enable edge/CDN full-page or stale-while-revalidate caching for HTML responses',
        'Eliminate slow upstream API/database queries before first byte flush',
        'Enable HTTP/2 or HTTP/3 and TLS session resumption on the origin',
        'Stream SSR HTML early instead of blocking on non-critical data'
      ],
      moreInfo: 'Every millisecond of TTFB directly delays FCP and LCP'
    }],
    ['document-latency-insight', {
      title: '⏱️ Reduce document request latency',
      impact: 'high',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Avoid server-side redirect chains on the landing document URL',
        'Serve HTML from CDN cache or optimize backend SSR rendering',
        'Ensure Brotli/Gzip compression is enabled on the HTML document'
      ],
      moreInfo: 'Lighthouse 13 document-latency-insight combines redirects, TTFB, and document compression'
    }],
    ['bootup-time', {
      title: '⚙️ Reduce JavaScript execution time',
      impact: 'high',
      effort: 'high',
      category: 'performance',
      howToFix: [
        'Code-split large bundles so non-critical routes/widgets load on demand',
        'Break up long main-thread tasks (>50 ms) with scheduler.yield()',
        'Audit heavy runtime dependencies and replace with lighter alternatives'
      ],
      moreInfo: 'Heavy JS parse, compile, and execution blocks main-thread responsiveness (TBT/INP)'
    }],
    ['mainthread-work-breakdown', {
      title: '🧵 Minimize main-thread work',
      impact: 'high',
      effort: 'high',
      category: 'performance',
      howToFix: [
        'Defer third-party scripts and non-critical hydration work',
        'Reduce excessive style recalculations and forced synchronous layouts',
        'Move CPU-intensive parsing or computations into Web Workers'
      ],
      moreInfo: 'Reducing main-thread work directly improves Total Blocking Time and Interaction to Next Paint'
    }],
    ['dom-size', {
      title: '🌳 Avoid an excessive DOM size',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Virtualize long lists and tables instead of rendering thousands of offscreen nodes',
        'Lazy-render collapsed tabs, modals, and below-the-fold sections',
        'Remove redundant wrapper elements from component templates'
      ],
      moreInfo: 'Large DOM trees increase memory footprint and style/layout recalculation cost'
    }],
    ['dom-size-insight', {
      title: '🌳 Optimize DOM size and depth',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Window or virtualize large lists/grids to keep live DOM nodes below ~1,400',
        'Flatten deeply nested component wrappers and prune hidden offscreen subtrees'
      ],
      moreInfo: 'Excessive DOM nodes slow down layout, paint, and INP interactions'
    }],
    ['font-display', {
      title: '🔤 Ensure text remains visible during webfont load',
      impact: 'medium',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Add font-display: swap (or optional) to @font-face declarations',
        'Preload only critical above-the-fold woff2 font files',
        'Match fallback system font metrics with size-adjust to avoid layout shifts'
      ],
      moreInfo: 'font-display: swap prevents invisible text (FOIT) and speeds up FCP/LCP for text'
    }],
    ['font-display-insight', {
      title: '🔤 Optimize webfont display behavior',
      impact: 'medium',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Set font-display: swap or optional on custom webfont rules',
        'Subset fonts to required unicode-range characters and serve WOFF2'
      ],
      moreInfo: 'Blocking font loads delay visible text rendering'
    }],
    ['uses-long-cache-ttl', {
      title: '💾 Serve static assets with an efficient cache policy',
      impact: 'medium',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Set Cache-Control: public, max-age=31536000, immutable for content-hashed assets',
        'Ensure CDN or origin preserves long cache lifetimes on JS, CSS, fonts, and images'
      ],
      moreInfo: 'Strong caching eliminates redundant downloads on repeat visits'
    }],
    ['cache-insight', {
      title: '💾 Improve static asset caching',
      impact: 'medium',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Configure long-lived immutable Cache-Control headers for fingerprinted static files',
        'Use content hashes in filenames so browsers can safely cache assets for 1 year'
      ],
      moreInfo: 'Lighthouse 13 cache-insight identifies repeat-visit bytes wasted due to short TTLs'
    }],
    ['modern-image-formats', {
      title: '🖼️ Serve images in next-gen formats (AVIF/WebP)',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Transcode JPEG/PNG photos to AVIF or WebP in your build or image CDN',
        'Use <picture> with type="image/avif" and type="image/webp" fallbacks'
      ],
      moreInfo: 'AVIF and WebP offer superior compression compared to PNG and JPEG'
    }],
    ['uses-optimized-images', {
      title: '🖼️ Efficiently encode and compress images',
      impact: 'medium',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Re-encode oversized raster images at quality 75-85 and strip metadata',
        'Enable automatic image optimization via CDN or framework Image component'
      ],
      moreInfo: 'Compressing images saves bandwidth and speeds up LCP image download'
    }],
    ['largest-contentful-paint-element', {
      title: '🎯 Optimize Largest Contentful Paint (LCP) element',
      impact: 'high',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Ensure the LCP image is directly discoverable in initial HTML (not JS-injected)',
        'Add fetchpriority="high" on the LCP <img> element and avoid loading="lazy"',
        'Inline critical styles needed to lay out the hero element'
      ],
      moreInfo: 'Optimizing the specific LCP node yields direct LCP improvements'
    }],
    ['lcp-discovery-insight', {
      title: '🔎 Make the LCP image discoverable immediately',
      impact: 'high',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Render the LCP <img> with a static src/srcset in the initial HTML document',
        'Add fetchpriority="high" and remove loading="lazy" from the hero image',
        'Avoid hiding the LCP image behind CSS background-image or client-only JS'
      ],
      moreInfo: 'Preload scanner discovery + fetchpriority="high" cuts LCP resource load delay'
    }],
    ['lcp-breakdown-insight', {
      title: '📊 Reduce bottlenecks in LCP sub-parts',
      impact: 'high',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Target the slowest LCP phase: TTFB, Resource Load Delay, Resource Load Duration, or Element Render Delay',
        'Preconnect/preload critical hero assets and avoid render-blocking CSS/JS before hero paint'
      ],
      moreInfo: 'Breaking LCP into its 4 phases pinpoints whether server, network, or rendering is the bottleneck'
    }],
    ['lcp-lazy-loaded', {
      title: '🚨 Remove lazy loading from the LCP image',
      impact: 'high',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Remove loading="lazy" from the above-the-fold hero/LCP image',
        'Add fetchpriority="high" so the browser prioritizes downloading it'
      ],
      moreInfo: 'Lazy loading above-the-fold images artificially delays Largest Contentful Paint'
    }],
    ['prioritize-lcp-image', {
      title: '⚡ Preload and prioritize the LCP image',
      impact: 'high',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Add <link rel="preload" as="image"> or fetchpriority="high" for the LCP resource',
        'Ensure the hero image URL is present in SSR HTML'
      ],
      moreInfo: 'Early prioritization eliminates resource load delay for the LCP image'
    }],
    ['layout-shift-elements', {
      title: '📐 Fix elements causing Cumulative Layout Shift (CLS)',
      impact: 'high',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Reserve explicit width/height or CSS aspect-ratio for shifting media and embeds',
        'Reserve fixed space for banners, cookie notices, or async slots above the fold',
        'Animate with CSS transform instead of layout properties'
      ],
      moreInfo: 'Eliminating unexpected shifts stabilizes visual layout (CLS <= 0.1)'
    }],
    ['cls-culprits-insight', {
      title: '📐 Resolve layout shift culprits (CLS)',
      impact: 'high',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Add explicit width/height or aspect-ratio to shifting images, iframes, and ad containers',
        'Avoid inserting dynamic UI above existing content without reserving space',
        'Ensure webfont swaps do not drastically alter line wrapping'
      ],
      moreInfo: 'Lighthouse 13 cls-culprits-insight pinpoints the exact DOM nodes shifting on load'
    }],
    ['unsized-images', {
      title: '📏 Set explicit width and height on image elements',
      impact: 'high',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Include intrinsic width and height attributes on all <img> tags',
        'Combine with CSS height: auto or aspect-ratio so the browser reserves layout space early'
      ],
      moreInfo: 'Missing image dimensions are one of the most common causes of CLS'
    }],
    ['forced-reflow-insight', {
      title: '🔄 Eliminate forced synchronous layouts (reflows)',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Batch DOM reads (offsetHeight, getBoundingClientRect) before performing DOM writes',
        'Use requestAnimationFrame for visual style mutations instead of interleaving reads/writes'
      ],
      moreInfo: 'Forced reflows block the main thread and degrade INP responsiveness'
    }],
    ['duplicated-javascript', {
      title: '♻️ Remove duplicate modules in JavaScript bundles',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Deduplicate shared dependencies across chunks in your bundler configuration',
        'Align package versions so multiple copies are not bundled'
      ],
      moreInfo: 'Duplicated JavaScript wastes transfer bytes and parse time'
    }],
    ['legacy-javascript', {
      title: '📜 Avoid serving legacy JavaScript to modern browsers',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Update Browserslist targets to modern browsers to drop unnecessary ES5 polyfills',
        'Check Babel/SWC/TypeScript target settings so modern syntax is preserved'
      ],
      moreInfo: 'Modern browsers natively support ES2020+ features without heavy polyfills'
    }],
    ['third-party-summary', {
      title: '🔌 Reduce the impact of third-party code',
      impact: 'medium',
      effort: 'high',
      category: 'performance',
      howToFix: [
        'Defer or lazy-load non-essential analytics, chat widgets, and marketing pixels',
        'Self-host critical third-party scripts or offload tags with Partytown/server-side tagging'
      ],
      moreInfo: 'Third-party scripts frequently consume significant main-thread time'
    }],
    ['third-party-facades', {
      title: '🎭 Lazy load third-party embeds with facades',
      impact: 'medium',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Replace heavy YouTube, Vimeo, or map embeds with lightweight static facades',
        'Load the full iframe only on user hover or click'
      ],
      moreInfo: 'Facades defer megabytes of third-party JS until user interaction'
    }],
    ['redirects', {
      title: '🔀 Avoid multiple page redirects',
      impact: 'medium',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Point links directly to the final canonical https/www URL',
        'Eliminate multi-hop HTTP -> HTTPS -> trailing-slash redirects at the edge'
      ],
      moreInfo: 'Each redirect adds an extra network round-trip before HTML begins downloading'
    }],
    ['uses-rel-preconnect', {
      title: '🔗 Preconnect to required critical origins',
      impact: 'medium',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Add <link rel="preconnect" href="..."> for top 1-3 critical CDN/font origins',
        'Avoid overusing preconnect on low-priority domains'
      ],
      moreInfo: 'Preconnecting warms DNS, TCP, and TLS handshakes early'
    }],
    // Lighthouse 13+ insight audit IDs — map onto existing guidance.
    ['image-delivery-insight', {
      title: '🖼️ Optimize image delivery',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Implement srcset attribute for different screen sizes',
        'Convert images to modern formats (WebP/AVIF)',
        'Compress and resize images to their display dimensions',
        'Lazy-load offscreen images with loading="lazy"'
      ],
      moreInfo: 'Lighthouse 13 collapses responsive/offscreen/unoptimized/modern-format audits into one insight'
    }],
    ['render-blocking-insight', {
      title: '🚫 Eliminate render-blocking resources',
      impact: 'high',
      effort: 'low',
      category: 'performance',
      howToFix: [
        'Inline critical CSS in <head>',
        'Load non-critical CSS asynchronously with rel="preload"',
        'Defer non-critical JavaScript',
        'Use resource hints like dns-prefetch and preconnect'
      ],
      moreInfo: 'Render-blocking resources delay First Contentful Paint'
    }],
    ['third-parties-insight', {
      title: '🔌 Reduce third-party impact',
      impact: 'medium',
      effort: 'high',
      category: 'performance',
      howToFix: [
        'Self-host critical third-party resources where possible',
        'Delay third-party scripts until after first interaction',
        'Use facades for embeds (video, social, widgets)',
        'Audit which third parties actually add value'
      ],
      moreInfo: 'Third-party scripts consume main-thread time and transfer budget'
    }],
    ['duplicated-javascript-insight', {
      title: '♻️ Remove duplicated JavaScript',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Deduplicate shared dependencies across bundles',
        'Use bundler analysis to find duplicate modules',
        'Centralize common libraries in a shared chunk',
        'Pin dependency versions to avoid duplicate copies'
      ],
      moreInfo: 'Duplicated JavaScript wastes bytes and parse time'
    }],
    ['legacy-javascript-insight', {
      title: '📜 Ship modern JavaScript',
      impact: 'medium',
      effort: 'medium',
      category: 'performance',
      howToFix: [
        'Target modern browsers and drop legacy polyfills',
        'Use module/nomodule pattern for differential serving',
        'Remove unnecessary transpilation down to ES5',
        'Audit babel/preset targets for overly old browsers'
      ],
      moreInfo: 'Legacy JavaScript polyfills bloat bundles for modern browsers'
    }],
    // Accessibility audits
    ['color-contrast', {
      title: '🎨 Ensure sufficient color contrast',
      impact: 'high',
      effort: 'low',
      category: 'accessibility',
      howToFix: [
        'Use contrast checking tools (WebAIM, Stark)',
        'Ensure 4.5:1 ratio for normal text, 3:1 for large text',
        'Test with different color blindness simulators',
        'Create a consistent color palette with good contrast'
      ],
      moreInfo: 'Good contrast helps users with visual impairments'
    }],
    ['image-alt', {
      title: '🖼️ Add alt text to images',
      impact: 'high',
      effort: 'low',
      category: 'accessibility',
      howToFix: [
        'Add descriptive alt attributes to all images',
        'Use empty alt="" for decorative images',
        'Describe image content and context',
        'Avoid redundant phrases like "image of"'
      ],
      moreInfo: 'Alt text is essential for screen readers and SEO'
    }],
    ['button-name', {
      title: '🔘 Ensure buttons have an accessible name',
      impact: 'high',
      effort: 'low',
      category: 'accessibility',
      howToFix: [
        'Add visible text or aria-label to icon-only <button> elements',
        'Avoid empty buttons whose meaning relies solely on CSS background icons'
      ],
      moreInfo: 'Screen readers announce unnamed buttons simply as "button"'
    }],
    ['html-has-lang', {
      title: '🌐 Add a valid lang attribute to <html>',
      impact: 'medium',
      effort: 'low',
      category: 'accessibility',
      howToFix: [
        'Set <html lang="en"> (or appropriate BCP-47 tag) in the root document template'
      ],
      moreInfo: 'Assistive technologies rely on html[lang] to choose the right pronunciation profile'
    }],
    // SEO audits
    ['meta-description', {
      title: '📝 Add meta description',
      impact: 'medium',
      effort: 'low',
      category: 'seo',
      howToFix: [
        'Write unique, descriptive meta descriptions (150-160 chars)',
        'Include target keywords naturally',
        'Make each page description unique',
        'Write compelling copy that encourages clicks'
      ],
      moreInfo: 'Meta descriptions improve click-through rates from search results'
    }],
    ['document-title', {
      title: '📋 Optimize page title',
      impact: 'high',
      effort: 'low',
      category: 'seo',
      howToFix: [
        'Write descriptive, unique titles for each page',
        'Keep titles under 60 characters',
        'Include primary keywords near the beginning',
        'Use consistent title structure across site'
      ],
      moreInfo: 'Page titles are crucial for search rankings and user experience'
    }],
    ['link-text', {
      title: '🔗 Use descriptive anchor link text',
      impact: 'medium',
      effort: 'low',
      category: 'seo',
      howToFix: [
        'Replace generic anchor copy ("click here", "learn more") with descriptive phrases'
      ],
      moreInfo: 'Descriptive link text helps search engines and screen-reader users understand link destinations'
    }]
  ]);

  generateRecommendations(
    data: PageSpeedInsightsResponse,
    options?: GenerateRecommendationsOptions
  ): RecommendationReport {
    const lighthouse = data.lighthouseResult;
    if (!lighthouse) {
      throw new Error('No Lighthouse data available');
    }

    const recommendations: Recommendation[] = [];
    const audits = lighthouse.audits || {};
    const performanceScore = lighthouse.categories?.performance?.score || 0;

    // Audit weights read from THIS response, not hardcoded: Lighthouse has
    // changed weights between versions, and a stale table would silently rank
    // by last year's priorities. Everything not in the performance category's
    // auditRefs weighs zero on the score.
    const weights = new Map<string, number>();
    for (const ref of lighthouse.categories?.performance?.auditRefs || []) {
      if (ref.weight) weights.set(ref.id, ref.weight);
    }

    // Multirun noise filter: an audit that failed in one run and passed in
    // another is the instrument moving, not a fact about the page. Only keep
    // faults that failed in EVERY distinct analysis.
    const failedInAllRuns = new Map<string, boolean>();
    const runs: any[] = (data as any).multirun?.runs ?? [];
    if (runs.length > 1) {
      for (const auditId of Object.keys(audits)) {
        failedInAllRuns.set(auditId, runs.every((r) => {
          const runAudit = (r?.lighthouseResult?.audits ?? r?.audits)?.[auditId];
          if (runAudit?.score === 1) return false;
          if (auditId.endsWith('-insight') && (runAudit?.details?.items?.length ?? 0) > 0) return true;
          return runAudit?.score != null && runAudit.score < 0.9;
        }));
      }
    }

    // Process failed audits and opportunities
    Object.entries(audits).forEach(([auditId, audit]) => {
      if (!audit) return;
      // Lighthouse 13+ insight audits are informational (score: null) but still
      // carry actionable items — surface them instead of skipping with the
      // other null-score audits.
      const isInsightWithItems =
        auditId.endsWith('-insight') && (audit.details?.items?.length ?? 0) > 0;
      if (audit.score === 1) return; // score 1 = pass, skip regardless
      if (!isInsightWithItems && audit.score == null) return;
      if (failedInAllRuns.get(auditId) === false) return;

      const baseRecommendation = this.auditMappings.get(auditId);
      if (!baseRecommendation) return;

      const { evidence, tokens } = this.extractAuditEvidence(audit);
      const frameworkAdvice = this.extractFrameworkAdvice(lighthouse.stackPacks, auditId);
      const sourceMatches =
        options?.workspaceDir && tokens.length > 0
          ? findWorkspaceMatches(options.workspaceDir, tokens)
          : [];

      const recommendation: Recommendation = {
        id: auditId,
        title: baseRecommendation.title || audit.title,
        description: audit.description || 'No description available',
        impact: baseRecommendation.impact || 'medium',
        effort: baseRecommendation.effort || 'medium',
        priority: this.calculatePriority(audit, baseRecommendation, weights.get(auditId)),
        category: baseRecommendation.category || 'performance',
        potentialSavings: audit.displayValue || undefined,
        howToFix: baseRecommendation.howToFix || ['Check Lighthouse documentation for specific guidance'],
        moreInfo: baseRecommendation.moreInfo,
        ...(evidence.length > 0 ? { evidence } : {}),
        ...(frameworkAdvice.length > 0 ? { frameworkAdvice } : {}),
        ...(sourceMatches.length > 0 ? { sourceMatches } : {}),
      };

      recommendations.push(recommendation);
    });

    // Sort by priority (highest first)
    recommendations.sort((a, b) => b.priority - a.priority);

    // Identify quick wins (low effort, medium+ impact)
    const quickWins = recommendations.filter(r => 
      r.effort === 'low' && (r.impact === 'high' || r.impact === 'medium')
    );

    const summary = this.generateSummary(recommendations, performanceScore);

    return {
      url: lighthouse.requestedUrl || 'Unknown',
      strategy: lighthouse.configSettings?.formFactor || 'unknown',
      overallScore: Math.round(performanceScore * 100),
      recommendations,
      quickWins,
      summary
    };
  }

  private flattenAuditItems(items: any[]): any[] {
    const out: any[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item.items)) {
        out.push(...this.flattenAuditItems(item.items));
      } else if (Array.isArray(item.value?.items)) {
        out.push(...this.flattenAuditItems(item.value.items));
      } else {
        out.push(item);
      }
    }
    return out;
  }

  private extractAuditEvidence(audit: any): { evidence: string[]; tokens: string[] } {
    const rawItems = audit?.details?.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return { evidence: [], tokens: [] };
    }

    const flatItems = this.flattenAuditItems(rawItems);
    const evidence: string[] = [];
    const tokens: string[] = [];
    const seen = new Set<string>();

    const addEvidence = (line: string) => {
      const cleaned = line.trim();
      if (cleaned && !seen.has(cleaned) && evidence.length < 5) {
        seen.add(cleaned);
        evidence.push(cleaned);
      }
    };

    for (const item of flatItems) {
      if (evidence.length >= 5 && tokens.length >= 10) break;

      if (typeof item.url === 'string' && item.url) {
        tokens.push(item.url);
        const parts: string[] = [item.url];
        const stats: string[] = [];
        if (typeof item.wastedBytes === 'number' && item.wastedBytes > 0) {
          stats.push(`save ${(item.wastedBytes / 1024).toFixed(1)} KB`);
        }
        if (typeof item.wastedMs === 'number' && item.wastedMs > 0) {
          stats.push(`save ${Math.round(item.wastedMs)} ms`);
        }
        if (typeof item.total === 'number' && item.total > 0) {
          stats.push(`${Math.round(item.total)} ms total`);
        }
        if (typeof item.totalBytes === 'number' && item.totalBytes > 0 && stats.length === 0) {
          stats.push(`${(item.totalBytes / 1024).toFixed(1)} KB`);
        }
        if (stats.length > 0) {
          parts.push(`(${stats.join(', ')})`);
        }
        addEvidence(parts.join(' '));
        continue;
      }

      if (item.node?.type === 'node' || item.node?.selector || item.node?.snippet) {
        const selector = item.node.selector || '';
        const snippet = item.node.snippet || '';
        if (selector) tokens.push(selector);
        if (snippet) tokens.push(snippet);
        const scorePart = typeof item.score === 'number' ? ` (shift: ${item.score.toFixed(3)})` : '';
        const label = selector
          ? `\`${selector}\`${scorePart}${snippet ? ` — ${String(snippet).slice(0, 80)}` : ''}`
          : String(snippet).slice(0, 100);
        addEvidence(label);
        continue;
      }

      if (typeof item.entity === 'string' && item.entity) {
        tokens.push(item.entity);
        const details: string[] = [];
        if (typeof item.mainThreadTime === 'number' && item.mainThreadTime > 0) {
          details.push(`${Math.round(item.mainThreadTime)} ms main-thread`);
        }
        if (typeof item.transferSize === 'number' && item.transferSize > 0) {
          details.push(`${(item.transferSize / 1024).toFixed(1)} KB`);
        }
        addEvidence(details.length > 0 ? `${item.entity} (${details.join(', ')})` : item.entity);
        continue;
      }

      if (typeof item.source === 'string' && item.source) {
        tokens.push(item.source);
        const suffix = typeof item.wastedBytes === 'number' && item.wastedBytes > 0
          ? ` (${(item.wastedBytes / 1024).toFixed(1)} KB wasted)`
          : '';
        addEvidence(`${item.source}${suffix}`);
        continue;
      }

      if (typeof item.subpart === 'string' && typeof item.duration === 'number') {
        addEvidence(`${item.subpart}: ${Math.round(item.duration)} ms`);
        continue;
      }

      if (typeof item.groupLabel === 'string' && typeof item.duration === 'number') {
        addEvidence(`${item.groupLabel}: ${Math.round(item.duration)} ms`);
        continue;
      }

      if (typeof item.statistic === 'string' && item.value !== undefined) {
        addEvidence(`${item.statistic}: ${item.value}`);
      }
    }

    return { evidence, tokens };
  }

  private extractFrameworkAdvice(
    stackPacks: StackPack[] | undefined,
    auditId: string
  ): string[] {
    if (!Array.isArray(stackPacks)) return [];
    const advice: string[] = [];
    for (const pack of stackPacks) {
      const desc = pack?.descriptions?.[auditId];
      if (typeof desc === 'string' && desc.trim()) {
        advice.push(`[${pack.title}] ${desc.trim()}`);
      }
    }
    return advice;
  }

  private calculatePriority(audit: any, baseRec: Partial<Recommendation>, weight?: number): number {
    let priority = 50; // Base priority

    // Real Lighthouse weight (from this response) dominates: a big saving on
    // an unweighted diagnostic does not move the score, so it is not first.
    if (weight !== undefined) {
      priority += Math.round(weight * 150);
    }

    // Impact scoring
    switch (baseRec.impact) {
      case 'high': priority += 30; break;
      case 'medium': priority += 20; break;
      case 'low': priority += 10; break;
    }

    // Effort scoring (less effort = higher priority)
    switch (baseRec.effort) {
      case 'low': priority += 20; break;
      case 'medium': priority += 10; break;
      case 'high': priority += 5; break;
    }

    // Audit score impact (lower score = higher priority)
    const score = audit.score || 0;
    priority += (1 - score) * 20;

    // Potential savings bonus
    if (audit.details?.type === 'opportunity') {
      priority += 15;
    }

    return Math.min(Math.max(Math.round(priority), 1), 100);
  }

  private generateSummary(recommendations: Recommendation[], performanceScore: number) {
    const highPriority = recommendations.filter(r => r.priority >= 80).length;
    const mediumPriority = recommendations.filter(r => r.priority >= 50 && r.priority < 80).length;
    const lowPriority = recommendations.filter(r => r.priority < 50).length;

    let estimatedImpact = 'Low';
    if (performanceScore < 0.5 && highPriority > 3) {
      estimatedImpact = 'Very High';
    } else if (performanceScore < 0.7 && highPriority > 1) {
      estimatedImpact = 'High';
    } else if (highPriority > 0 || mediumPriority > 2) {
      estimatedImpact = 'Medium';
    }

    return {
      totalRecommendations: recommendations.length,
      highPriority,
      mediumPriority,
      lowPriority,
      estimatedImpact
    };
  }

  formatRecommendations(report: RecommendationReport): string {
    const scoreNum = Math.round(report.overallScore);
    const rating = getScoreRating(scoreNum);
    const bar = renderScoreBar(scoreNum, 16);

    let output = `# 🚀 Performance Recommendations\n\n`;
    output += `**URL:** ${report.url}\n`;
    output += `**Current Score:** ${report.overallScore}/100\n`;
    output += `\`${bar}\` **${report.overallScore}/100** ${rating.emoji} *(${rating.label})*\n`;
    output += `**Device:** ${report.strategy}\n\n`;

    // Summary
    output += `## 📊 Summary\n`;
    output += `> 🔴 **${report.summary.highPriority}** High &nbsp;|&nbsp; 🟡 **${report.summary.mediumPriority}** Medium &nbsp;|&nbsp; 🟢 **${report.summary.lowPriority}** Low &nbsp;|&nbsp; **Impact:** ${report.summary.estimatedImpact}\n\n`;
    output += `- **Total Recommendations:** ${report.summary.totalRecommendations}\n`;
    output += `- **High Priority:** ${report.summary.highPriority} 🔴\n`;
    output += `- **Medium Priority:** ${report.summary.mediumPriority} 🟡\n`;
    output += `- **Low Priority:** ${report.summary.lowPriority} 🟢\n`;
    output += `- **Estimated Impact:** ${report.summary.estimatedImpact}\n\n`;

    // Quick wins
    if (report.quickWins.length > 0) {
      output += `## ⚡ Quick Wins (Low Effort, High Impact)\n`;
      report.quickWins.slice(0, 5).forEach((rec, i) => {
        output += `### ${i + 1}. ${rec.title}\n`;
        output += `**Priority Score:** ${rec.priority}/100 | **Impact:** ${rec.impact} | **Effort:** ${rec.effort}\n\n`;
        output += `${rec.description}\n\n`;
        output += `**How to fix:**\n`;
        rec.howToFix.forEach(fix => output += `- ${fix}\n`);
        output += `\n`;
        if (rec.evidence && rec.evidence.length > 0) {
          output += `**Concrete Evidence:**\n`;
          rec.evidence.forEach(ev => output += `- ${ev}\n`);
          output += `\n`;
        }
        if (rec.sourceMatches && rec.sourceMatches.length > 0) {
          output += `**Workspace Source Files:**\n`;
          rec.sourceMatches.forEach(m => output += `- \`${m}\`\n`);
          output += `\n`;
        }
        if (rec.potentialSavings) {
          output += `**Potential Savings:** ${rec.potentialSavings}\n\n`;
        }
      });
    }

    // All recommendations by priority
    output += `## 📋 All Recommendations (Priority Order)\n`;
    report.recommendations.slice(0, 10).forEach((rec, i) => {
      const priorityEmoji = rec.priority >= 80 ? '🔴' : rec.priority >= 50 ? '🟡' : '🟢';
      output += `### ${i + 1}. ${rec.title} ${priorityEmoji}\n`;
      output += `**Score:** ${rec.priority}/100 | **Category:** ${rec.category} | **Impact:** ${rec.impact} | **Effort:** ${rec.effort}\n\n`;
      
      if (rec.potentialSavings) {
        output += `**Potential Savings:** ${rec.potentialSavings}\n\n`;
      }
      
      output += `${rec.description}\n\n`;
      output += `**Action Steps:**\n`;
      rec.howToFix.slice(0, 3).forEach(fix => output += `- ${fix}\n`);

      if (rec.evidence && rec.evidence.length > 0) {
        output += `\n**Concrete Evidence:**\n`;
        rec.evidence.forEach(ev => output += `- ${ev}\n`);
      }

      if (rec.frameworkAdvice && rec.frameworkAdvice.length > 0) {
        output += `\n**Framework Guidance:**\n`;
        rec.frameworkAdvice.forEach(tip => output += `- ${tip}\n`);
      }

      if (rec.sourceMatches && rec.sourceMatches.length > 0) {
        output += `\n**Workspace Source Files:**\n`;
        rec.sourceMatches.forEach(m => output += `- \`${m}\`\n`);
      }
      
      if (rec.moreInfo) {
        output += `\n*💡 ${rec.moreInfo}*\n`;
      }
      output += `\n---\n\n`;
    });

    return output;
  }
}
