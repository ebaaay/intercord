r=0
bash review270/run.sh hog forum fair 2>&1 | grep -E "R270|panicked|===|rror" || r=1
git apply review270/forum311.patch && MIX_ENV=dev mix compile >/dev/null 2>&1 || r=1; echo "=== with 311"
sed -i "s/^cp review270.*//" review270/run.sh; bash review270/run.sh forum 2>&1 | grep -E "R270|panicked|rror" || r=1
git apply -R review270/forum311.patch || r=1
mix test > /tmp/mix.log 2>&1 && echo "mix passed" || { r=1; echo "mix FAILED"; }; grep -E "^  +[0-9]+\) test|tests,|Result" /tmp/mix.log
MIX_ENV=test python3 review270/mut.py || r=1
exit $r
