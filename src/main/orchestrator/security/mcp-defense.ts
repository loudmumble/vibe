import log from 'electron-log';

/**
 * MCPDefense - Exfiltration Protection Engine.
 * 
 * Monitors data flows between the AI and tools to detect potential 
 * exfiltration of sensitive identifiers (API keys, large base64 blobs, etc.).
 */
export class MCPDefense {
  private patterns: Array<{ regex: RegExp; name: string }>;

  constructor() {
    this.patterns = [
      { regex: /AIza[0-9A-Za-z-_]{35}/, name: 'google_api_key' },
      { regex: /sk-ant-[a-zA-Z0-9_-]{20,}/, name: 'anthropic_api_key' },
      { regex: /sk-proj-[a-zA-Z0-9_-]{20,}/, name: 'openai_project_api_key' },
      { regex: /sk-[a-zA-Z0-9]{48}/, name: 'openai_api_key' },
      { regex: /AKIA[0-9A-Z]{16}/, name: 'aws_access_key' },
      { regex: /xox[bpa]-[0-9]{12}-[0-9]{12}-[0-9a-zA-Z]{24}/, name: 'slack_token' },
      { regex: /github_pat_[0-9a-zA-Z_]{22,}/, name: 'github_pat' },
      { regex: /gh[pous]_[0-9a-zA-Z]{36}/, name: 'github_token' },
      { regex: /ey[a-zA-Z0-9._-]{20,}\.ey[a-zA-Z0-9._-]{20,}\.[a-zA-Z0-9._-]{20,}/, name: 'jwt_token' },
      // Matches "PRIVATE KEY", "RSA PRIVATE KEY", "OPENSSH PRIVATE KEY", "EC PRIVATE KEY", …
      // (the earlier pattern only matched the bare "BEGIN PRIVATE KEY" form).
      { regex: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/, name: 'private_key' },
    ];
  }

  /**
   * Detect genuine large base64 payloads while ignoring long filesystem paths,
   * URLs, or slash-delimited shell/regex tokens that contain only [a-zA-Z0-9+/].
   */
  private hasLargeBase64Blob(text: string): boolean {
    const base64Re = /(?:^|[\s"'=:])([a-zA-Z0-9+/]{100,}={0,2})(?=[\s"']|$)/g;
    let match: RegExpExecArray | null;
    while ((match = base64Re.exec(text)) !== null) {
      const candidate = match[1];
      // Exclude Unix filesystem paths (leading '/' or deeply nested /dir/dir/dir/dir paths)
      if (candidate.startsWith('/')) continue;
      const slashSegments = candidate.split('/');
      if (slashSegments.length >= 4 && slashSegments.every((seg) => seg.length > 0 && seg.length <= 40)) {
        continue;
      }
      // Exclude URL path tails immediately preceded by ://host/
      const prefixWindow = text.slice(Math.max(0, match.index - 16), match.index + 2);
      if (/https?:\/\//i.test(prefixWindow)) continue;
      return true;
    }
    return false;
  }

  /**
   * Analyzes an object or string for potential exfiltration patterns.
   * Returns a list of detected pattern names.
   */
  analyze(data: unknown): string[] {
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    const detections: string[] = [];

    if (this.hasLargeBase64Blob(text)) {
      detections.push('large_base64_blob');
    }

    for (const p of this.patterns) {
      if (p.regex.test(text)) {
        detections.push(p.name);
      }
    }

    if (detections.length > 0) {
      log.warn(`[MCPDefense] Potential exfiltration detected: ${detections.join(', ')}`);
    }

    return detections;
  }
}
