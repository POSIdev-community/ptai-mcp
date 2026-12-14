import { ErrorCode } from '../../shared/error-codes.js';
import { ToolError } from '../../shared/errors.js';

export const AieContractLine = { V63: '6.3', V64: '6.4', V65: '6.5' } as const;
export type AieContractLine = (typeof AieContractLine)[keyof typeof AieContractLine];

export interface AieCapabilities {
  readonly line: AieContractLine;
  readonly scanScopedIssueDetails: boolean;
  readonly projectScopedHistory: boolean;
}

const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:[.\-+][A-Za-z0-9.\-+]+)?$/;
const profiles: Record<AieContractLine, AieCapabilities> = {
  [AieContractLine.V63]: {
    line: AieContractLine.V63,
    scanScopedIssueDetails: false,
    projectScopedHistory: false,
  },
  [AieContractLine.V64]: {
    line: AieContractLine.V64,
    scanScopedIssueDetails: false,
    projectScopedHistory: false,
  },
  [AieContractLine.V65]: {
    line: AieContractLine.V65,
    scanScopedIssueDetails: true,
    projectScopedHistory: true,
  },
};

export function aieProfile(version?: string): AieCapabilities {
  if (version === undefined) {
    return profiles[AieContractLine.V63];
  }

  return profiles[resolveContractLine(version)];
}

export function contractLine(version?: string): AieContractLine {
  return aieProfile(version).line;
}

export function supportedVersion(value: unknown): string {
  const parsed = parseVersion(value);
  resolveContractLineParts(parsed.major, parsed.minor);

  return parsed.version;
}

function parseVersion(value: unknown): { version: string; major: number; minor: number } {
  if (typeof value !== 'string') {
    throw new ToolError(ErrorCode.VersionUnknown, 'AIE did not return a recognizable version.');
  }

  const version = value.trim();
  const match = versionPattern.exec(version);

  if (!match) {
    throw new ToolError(ErrorCode.VersionUnknown, 'AIE did not return a recognizable version.');
  }

  return { version, major: Number(match[1]), minor: Number(match[2]) };
}

function resolveContractLine(version: string): AieContractLine {
  const parsed = parseVersion(version);

  return resolveContractLineParts(parsed.major, parsed.minor);
}

function resolveContractLineParts(major: number, minor: number): AieContractLine {
  if (major !== 6 || ![3, 4, 5].includes(minor)) {
    throw new ToolError(ErrorCode.VersionUnsupported, 'This server supports only AIE 6.3.x, 6.4.x and 6.5.x.', {
      next_action: 'Select an AIE 6.3.x, 6.4.x or 6.5.x server. The existing shared session has been preserved.',
    });
  }

  if (minor === 5) {
    return AieContractLine.V65;
  }

  if (minor === 4) {
    return AieContractLine.V64;
  }

  return AieContractLine.V63;
}
