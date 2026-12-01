# The CSV schema is folio,importe. Both fields may be quoted.
function fail(message) {
    print FILENAME ":" FNR ": " message > "/dev/stderr"
    failed = 1
    exit 2
}

function unquote(value) {
    sub(/^ +/, "", value)
    sub(/ +$/, "", value)
    if (value ~ /^"[^"]*"$/)
        return substr(value, 2, length(value) - 2)
    return value
}

function cents(value,    pieces, parts, fractional, sign) {
    sign = value ~ /^-/ ? -1 : 1
    sub(/^-/, "", value)
    if (value !~ /^[0-9]+(\.[0-9][0-9]?)?$/)
        fail("importe invalido")
    parts = split(value, pieces, /[.]/)
    if (length(pieces[1]) > 12)
        fail("importe fuera de rango")
    fractional = parts == 2 ? pieces[2] : ""
    return sign * (pieces[1] * 100 + substr(fractional "00", 1, 2))
}

function amount(count, value) {
    return count == 1 ? sprintf("%.0f", value) : "null"
}

{
    sub(/\r$/, "", $0)
    if (FNR == 1)
        sub(/^\357\273\277/, "", $0)
    if (split($0, fields, ",") != 2)
        fail("se esperaban dos columnas")
    folio = unquote(fields[1])
    value = unquote(fields[2])
    if (FNR == 1) {
        if (folio != "folio" || value != "importe")
            fail("encabezado esperado: folio,importe")
        headers++
        next
    }
    if (FNR > 2001)
        fail("limite de 2000 filas por archivo")
    if (length(folio) > 64 || folio !~ /^[A-Za-z0-9_.:-]+$/)
        fail("folio invalido")
    value = cents(value)
    # Preserve lexical IDs such as 01 and 1 and emit rows in input order.
    key = "f:" folio
    if (!(key in seen)) {
        seen[key] = 1
        keys[++total] = key
    }
    if (FILENAME == ARGV[1]) {
        order_count[key]++
        order_cents[key] = value
    } else {
        payment_count[key]++
        payment_cents[key] = value
    }
}

END {
    if (failed)
        exit 2
    if (headers != 2)
        fail("ambos CSV deben incluir el encabezado")

    printf "{\"rows\":["
    for (row = 1; row <= total; row++) {
        key = keys[row]
        orders = order_count[key] + 0
        payments = payment_count[key] + 0
        if (orders > 1 || payments > 1)
            status = "duplicate"
        else if (payments == 0)
            status = "missing_payment"
        else if (orders == 0)
            status = "unmatched_payment"
        else if (order_cents[key] != payment_cents[key])
            status = "mismatch"
        else
            status = "matched"
        counts[status]++
        printf "%s{\"folio\":\"%s\",\"order_cents\":%s,\"payment_cents\":%s,", \
            row == 1 ? "" : ",", substr(key, 3), amount(orders, order_cents[key]), amount(payments, payment_cents[key])
        printf "\"order_count\":%d,\"payment_count\":%d,\"status\":\"%s\"}", orders, payments, status
    }
    printf "],\"counts\":{\"matched\":%d,\"mismatch\":%d,\"missing_payment\":%d,\"unmatched_payment\":%d,\"duplicate\":%d}}\n", \
        counts["matched"], counts["mismatch"], counts["missing_payment"], counts["unmatched_payment"], counts["duplicate"]
}
