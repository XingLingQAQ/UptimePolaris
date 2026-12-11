import { parseOptions, type Monitor, type ProbeSource } from '../../types';

export function queueEligible(monitor: Monitor): boolean {
  if (!monitor.active || !['http', 'http_chain', 'tcp'].includes(monitor.type)) return false;
  const options = parseOptions<{ check_source?: ProbeSource; check_sources?: ProbeSource[] }>(monitor.options_json);
  return !options.check_sources && options.check_source?.type !== 'agent';
}
