#!/bin/sh
set -eu

if [ "$1" = -j ]; then
    if [ ! -f "$OPENED" ]; then
        printf '[]'
        exit 0
    fi
    IFS= read -r viewer < "$OPENED"
    title=$(/usr/bin/sed -n 's/.*<title>\(.*\)<\/title>.*/\1/p' "$viewer")
    if [ "$2" = activewindow ]; then
        printf '{"address":"0x1234","class":"FakeBrowser","title":"%s - Browser","workspace":{"id":5}}' "$title"
    elif [ "$MODE" = ambiguous ]; then
        printf '[{"address":"0x1234","class":"FakeBrowser","title":"%s","workspace":{"id":5}},{"address":"0xabcd","class":"FakeBrowser","title":"%s","workspace":{"id":6}}]' "$title" "$title"
    else
        class=FakeBrowser
        address=0x1234
        if [ "$MODE" = invalid ]; then address='0x1234;unexpected'; fi
        if [ "$MODE" = changed ]; then
            if [ -f "$SEEN" ]; then class=Changed; else printf seen > "$SEEN"; fi
        fi
        printf '[{"address":"%s","class":"%s","title":"%s - Browser","workspace":{"id":5}},{"address":"0xabcd","class":"Other","title":"Other window","workspace":{"name":"special:minimized"}}]' "$address" "$class" "$title"
    fi
elif [ "$1" = dispatch ]; then
    printf '%s' "${3:-$2}" > "$FOCUSED"
    if [ "$MODE" = legacy ]; then
        [ "$2" = focuswindow ] && [ "$3" = address:0x1234 ] || exit 1
    else
        [ "$2" = 'hl.dsp.focus({ window = "address:0x1234" })' ] || exit 1
    fi
    printf ok
fi
