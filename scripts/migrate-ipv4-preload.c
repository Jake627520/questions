/*
 * Limit getaddrinfo() to IPv4 for non-numeric hostnames.
 *
 * prisma migrate deploy links the schema engine dynamically and resolves the
 * database host with getaddrinfo(). That lookup can return IPv6 ahead of
 * IPv4. Prisma 5.22 wraps the whole connect in one timeout (default 5s), so a
 * hanging first address is reported as P1001 without a later address being
 * tried. NODE_OPTIONS=--dns-result-order=ipv4first does not affect this
 * binary.
 *
 * The hostname string is left unchanged, so TLS server name indication and
 * certificate checks still use the original host. Numeric addresses are passed
 * through, which keeps an explicit IPv6 literal working.
 *
 * This library must not print the node name, the service, or any address.
 */
#define _GNU_SOURCE

#include <arpa/inet.h>
#include <dlfcn.h>
#include <netdb.h>
#include <string.h>

typedef int (*getaddrinfo_fn)(
    const char *node,
    const char *service,
    const struct addrinfo *hints,
    struct addrinfo **res);

int getaddrinfo(const char *node, const char *service,
                const struct addrinfo *hints, struct addrinfo **res) {
    getaddrinfo_fn next = (getaddrinfo_fn)dlsym(RTLD_NEXT, "getaddrinfo");
    if (!next || !res) {
        return EAI_FAIL;
    }
    if (!node) {
        return next(node, service, hints, res);
    }

    unsigned char numeric[sizeof(struct in6_addr)];
    if (inet_pton(AF_INET, node, numeric) == 1 || inet_pton(AF_INET6, node, numeric) == 1) {
        return next(node, service, hints, res);
    }

    struct addrinfo forced;
    if (hints) {
        forced = *hints;
    } else {
        memset(&forced, 0, sizeof(forced));
    }
    forced.ai_family = AF_INET;
    return next(node, service, &forced, res);
}
