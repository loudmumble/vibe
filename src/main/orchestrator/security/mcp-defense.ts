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
      { regex: /[a-zA-Z0-9+/]{100,}={0,2}(?:[\s"']|$)/, name: 'large_base64_blob' },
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
   * Analyzes an object or string for potential exfiltration patterns.
   * Returns a list of detected pattern names.
   */
  analyze(data: unknown): string[] {
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    const detections: string[] = [];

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
