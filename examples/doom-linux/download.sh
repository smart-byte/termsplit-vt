# download URL SHA256 FILE: fetches a file from an official address into FILE, once. The answer
# is written to FILE.part and takes the name FILE only when its SHA-256 is the expected one, so a
# wrong or cut answer is never kept.
download() {
	if [ ! -f "$3" ]; then
		curl -fsSL -o "$3.part" "$1" || return 1
		if ! echo "$2  $3.part" | sha256sum -c --quiet - >/dev/null 2>&1; then
			rm -f "$3.part"
			echo "$1 did not answer with the file of SHA-256 $2" >&2
			return 1
		fi
		mv "$3.part" "$3"
	fi
	echo "$2  $3" | sha256sum -c --quiet - >/dev/null 2>&1 ||
		{ echo "$3 is not the file of SHA-256 $2: remove it to download it again" >&2; return 1; }
}
