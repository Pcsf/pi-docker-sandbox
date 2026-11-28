#!/bin/sh
# Firewall for a network namespace that other containers join. Private and
# reserved destinations are refused; the resolvers of /etc/resolv.conf stay
# reachable on port 53 only, since a home resolver is itself a private address.
# IPv6 devices on a LAN hold public addresses, so the host's own IPv6 prefixes
# arrive in PI_LAN_PREFIXES6 and are refused by name.
set -eu
export XTABLES_LOCKFILE=/tmp/xtables.lock

table() {
    printf '%s\n' '*filter' ':INPUT ACCEPT [0:0]' ':FORWARD DROP [0:0]' ':OUTPUT ACCEPT [0:0]' '-A OUTPUT -o lo -j ACCEPT'
}

names() {
    awk -v form="$1" '$1 == "nameserver" && $2 ~ form { print $2 }' /etc/resolv.conf | while read -r resolver; do
        printf '%s\n' "-A OUTPUT -d $resolver -p udp --dport 53 -j ACCEPT" "-A OUTPUT -d $resolver -p tcp --dport 53 -j ACCEPT"
    done
}

refuse() {
    for range in "$@"; do printf '%s\n' "-A OUTPUT -d $range -j REJECT"; done
}

{
    table
    names '^[0-9a-fA-F]*:[0-9a-fA-F:]*$'
    # Router and neighbour discovery and the multicast listener report, which
    # an IPv6 link runs on.
    for type in 133 135 136 143; do printf '%s\n' "-A OUTPUT -p ipv6-icmp --icmpv6-type $type -j ACCEPT"; done
    for prefix in ${PI_LAN_PREFIXES6:-}; do
        case "$prefix" in
            *[!0-9a-fA-F:/]* | *:*/*/* | /* | */) ;;
            *:*/*) refuse "$prefix" ;;
        esac
    done
    refuse 2001::/32 2001:10::/28 2001:20::/28 2001:db8::/32 2002::/16 3fff::/20
    printf '%s\n' '-A OUTPUT ! -d 2000::/3 -j REJECT' COMMIT
} | ip6tables-restore --wait 10

{
    table
    names '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'
    refuse 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 \
        192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 \
        203.0.113.0/24 224.0.0.0/3
    printf '%s\n' COMMIT
} | iptables-restore --wait 10

touch /tmp/lan-block-ready
exec sleep infinity
