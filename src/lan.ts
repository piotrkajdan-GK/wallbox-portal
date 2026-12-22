import { networkInterfaces } from "node:os";

const VIRTUAL = /vethernet|virtualbox|vmware|hyper-v|wsl|docker|tailscale|zerotier|loopback|^(br-|veth|tun|tap)/i;

/** Adresy IPv4 tego komputera w sieci lokalnej. Karty wirtualne pomijamy, bo wallbox ich nie zobaczy. */
export function lanAddresses(interfaces = networkInterfaces()): string[] {
  return Object.entries(interfaces)
    .filter(([name]) => !VIRTUAL.test(name))
    .flatMap(([, addresses]) => addresses ?? [])
    .filter((a) => a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254."))
    .map((a) => a.address);
}
