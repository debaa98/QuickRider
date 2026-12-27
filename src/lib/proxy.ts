import { BlockList, isIPv6 } from 'node:net';

const privateNets = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['169.254.0.0', 16]] as const) {
  privateNets.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) privateNets.addSubnet(net, bits, 'ipv6');

/**
 * Which X-Forwarded-For entries to believe. The peer that connects to us must be on a private
 * network, as a platform's own proxy is; someone connecting directly cannot fake their address.
 */
export function trustProxy(hops: number): false | ((address: string, hop: number) => boolean) {
  if (hops === 0) return false;
  return (address, hop) => {
    if (hop > 0) return hop < hops;
    const ip = address.replace(/^::ffff:(?=\d+\.)/i, '');
    return privateNets.check(ip, isIPv6(ip) ? 'ipv6' : 'ipv4');
  };
}
