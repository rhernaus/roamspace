#!/bin/bash
# T3 Code. A workspace starts with the one in /opt/roamspace. Did it get another one while it ran? Then the service on the machine says here
# in which folder that is. T3 Code finds its own files through its real path, so this ends with that one.
read -r folder 2> /dev/null < /run/away/out/t3 && t3=/run/roamspace-programs/$folder/t3/t3 && [ -x "$t3" ] || t3=/opt/roamspace/t3/t3
# With the name that it always had, by which others look for it.
exec -a t3 "$t3" "$@"
