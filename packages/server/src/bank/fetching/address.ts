import { isIP } from 'node:net'

import { isInternalAddress } from '@opengewerk/platform-server'

/**
 * Why an address is not one of a bank, or null where it is. The server sends
 * the login and the PIN there, so it takes what the banks have and nothing
 * else: HTTPS on its port, on the internet. The push service of a device is
 * asked the same (`endpointProblem` of the foundation).
 *
 * Whether a name points inside of a network is not asked: the library of the
 * connection takes no resolver of its own. Before an address can be typed in
 * by somebody, that has to be closed.
 */
export function bankAddressProblem(address: string): string | null {
  let url: URL

  try {
    url = new URL(address)
  } catch {
    return 'Die Adresse der Bank ist keine Adresse.'
  }

  if (url.protocol !== 'https:') {
    return 'Eine Bank wird nur über HTTPS erreicht.'
  }

  if (url.port !== '') {
    return 'Eine Bank antwortet auf dem Port für HTTPS, nicht auf einem anderen.'
  }

  if (url.username !== '' || url.password !== '') {
    return 'Die Adresse der Bank trägt Zugangsdaten, das tut keine.'
  }

  const host = url.hostname.replace(/^\[(.*)\]$/, '$1')

  if (isIP(host) !== 0 && isInternalAddress(host)) {
    return 'Die Adresse der Bank liegt in einem internen Netz.'
  }

  return null
}
