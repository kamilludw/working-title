import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { Effect } from 'effect'
import { type Project, SCRATCH } from '../../shared/domain.ts'
import { replaceFile } from '../context/sharedDocs.ts'
import { Exec } from '../Exec.ts'
import { tryGit } from '../git/git.ts'
import { repoIn } from '../github/branch.ts'

/** Names that many projects have, and that this Mac's list of words lacks. */
const COMMON = new Set(
  `backend backoffice config configs datastore demo-app dotfiles frontend homepage infra landing-page metadata middleware
  mobile-app monorepo my-app side-project storefront terraform test-app toolkit typescript web-app webapp webshop website
  design-system workspace workflows`.split(/\s+/),
)
/** Whether a name can only mean this project. `words`: one per line. */
const isTelling = (name: string, words: string) => {
  const small = name.toLowerCase()
  const isWord = (word: string) => COMMON.has(word) || `\n${words}\n`.includes(`\n${word}\n`)
  return name.length >= 5 && !isWord(small) && !isWord(small.replace(/s$/, ''))
}

/** A project's folder, and where it is on a server, as `host/owner/name`. */
export interface Place {
  readonly folder: string
  readonly repo: string | null
}
/** What `GH` looks for: kind, text and repo, apart by tabs. The longer names of a project come first. */
export const namesOf = (home: string, places: ReadonlyArray<Place>, words: string) =>
  [
    ['home', home, ''],
    ...places.flatMap(({ folder, repo }) => {
      const full = repo?.slice(repo.indexOf('/') + 1)
      const short = [basename(folder), ...(full ? [basename(full)] : [])].filter((name) => isTelling(name, words))
      const names = new Map([...(full ? [full] : []), ...short].map((name) => [name.toLowerCase(), name]))
      return [...names.values()].map((name) => ['project', name, repo ?? ''])
    }),
  ]
    .filter((line) => !/[\t\n]/.test(line.join('')))
    .map((line) => `${line.join('\t')}\n`)
    .join('')

/** Where git goes for the project, also when its settings have a short form of the address. */
const addressOf = (cwd: string) =>
  tryGit(['remote', '-v'], { cwd }).pipe(
    // A folder that is gone, or on a disk that isn't there, still has a name.
    Effect.orElseSucceed(() => ({ stdout: '' })),
    Effect.map(({ stdout }) => {
      const remotes = [...stdout.matchAll(/^(.+)\t(.+) \(fetch\)/gm)]
      return (remotes.find(([, name]) => name === 'origin') ?? remotes[0])?.[2] ?? ''
    }),
  )
/** What SSH's settings mean by a host, such as `github-work` for a second account. `gh` asks the same way. */
const realHost = Effect.fnUntraced(function* (host: string, cwd: string) {
  const exec = yield* Exec
  const { stdout } = yield* Effect.orElseSucceed(exec.run('ssh', ['-G', '--', host], { cwd, timeout: 5_000 }), () => ({
    stdout: '',
  }))
  const real = /^hostname (.+)$/m.exec(stdout)?.[1] ?? host
  // Its door for networks that block the usual one.
  return real === 'ssh.github.com' ? 'github.com' : real
})
const placeOf = Effect.fnUntraced(function* ({ path }: Pick<Project, 'path'>) {
  const url = yield* addressOf(path)
  const [, host] = /^(?:\w+:\/\/)?(?:[^/@]*@)?([^/:@]+)[:/]/.exec(url) ?? []
  const repo = repoIn(url)
  if (!host || !repo) return { folder: path, repo: null } satisfies Place
  const isSsh = url.startsWith('ssh://') || !url.includes('://')
  return { folder: path, repo: `${isSsh && host !== 'github.com' ? yield* realHost(host, path) : host}/${repo}` }
})
/** Writes the names of the user's projects next to the script. */
export const writeNames = (folder: string, projects: Effect.Effect<ReadonlyArray<Project>>) =>
  Effect.gen(function* () {
    const own = (yield* projects).filter(({ id }) => id !== SCRATCH)
    const places = yield* Effect.forEach(own, placeOf, { concurrency: 4 })
    yield* Effect.tryPromise(async () => {
      const words = await readFile('/usr/share/dict/words', 'utf8').catch(() => '')
      await replaceFile(join(folder, 'names'), namesOf(homedir(), places, words.toLowerCase()), 0o600)
    })
  }).pipe(Effect.catch((error) => Effect.logWarning('could not write the names of the projects', error)))

/**
 * What `gh` is for the commands of a chat's Claude: the real one, but for a text that names a private project of the
 * user, or has their home folder in it, and would go to a public repo. It gets the text as it is sent, also from a loop
 * or a script. Only when it finds one it asks the real `gh` whether that repo, and that project, are public.
 *
 * A guard against accidents: in doubt about where a text goes nothing is sent, but what it doesn't know goes through.
 */
export const GH = String.raw`#!/usr/bin/perl
use strict;
use Cwd 'abs_path';
use Fcntl 'F_SETFD';
use File::Basename qw(basename dirname);
use File::Temp 'tempfile';

my $own = abs_path(dirname($0));
# When one is closed, perl opens a file of its own or this script in its place, and gh would read or write that.
for ([\*STDIN, '<'], [\*STDOUT, '>'], [\*STDERR, '>']) {
  my ($handle, $way) = @$_;
  my $path = "\0" x 1024;
  # F_GETPATH
  fcntl $handle, 50, $path;
  open $handle, $way, '/dev/null' if !-e $handle || $path =~ m{^((/System)?/Library/Perl/|\Q$own\E/gh\0)};
}
my @path = map { $_ eq '' ? '.' : $_ } split /:/, $ENV{PATH};
# Another build of the app has one too, so it is only looked for after this one.
my ($last) = grep { (abs_path($path[$_]) // '') eq $own } reverse 0 .. $#path;
my ($gh) = grep { -x && !-d } map { "$_/gh" } @path[(defined $last ? $last + 1 : 0) .. $#path];
unless ($gh) {
  print STDERR "gh: command not found\n";
  exit 127;
}
my @given = @ARGV;
sub pass {
  exec { $gh } $gh, @given;
  print STDERR "gh: $!\n";
  exit 126;
}

my $isApi = ($ARGV[0] // '') eq 'api';
my (@words, @texts, @files, $target, $method, $hasFields, $host);
my %text = map { $_ => 1 } qw(--title -t --body -b --notes -n --comment -c --subject --desc -d);
sub other {
  my ($value, $at) = @_;
  my ($file, $label) = $value =~ /^(.+?)(?:#([^#\/]*))?$/s;
  if (($words[0] // '') eq 'gist' && ($value eq '-' || -e $value)) {
    push @files, [$at, '', $value];
    push @texts, basename($value);
    return;
  }
  if (defined $file && -e $file) {
    push @texts, basename($file), $label // '';
    return;
  }
  $target = "$1/$2" if $value =~ m{^https?://([^/]+)/([^/]+/[^/]+)/(?:issues|pull)/\d+};
  push @texts, $value;
}
for (my $at = 0; $at < @ARGV; $at++) {
  my $arg = $ARGV[$at];
  if ($arg !~ /^-./) {
    if (@words < 2) { push @words, $arg } else { other($arg, $at) }
    next;
  }
  if (@words == 2 && !$isApi) {
    # There they take no value.
    delete @text{qw(--comment -c)} if $words[1] eq 'review';
    delete $text{'-d'} if $words[0] ne 'gist';
  }
  my ($flag, $value, $start) = ($arg, undef, '');
  if ($arg =~ /^(--[^=]+)=(.*)$/s) { ($flag, $value, $start) = ($1, $2, "$1=") }
  # -Fbody.md, or -dF body.md
  elsif ($arg =~ /^(-\w)(.+)$/s) {
    if ($1 ne '-F' && $2 =~ /^\w*F$/) { $flag = '-F' } else { ($flag, $value, $start) = ($1, $2, $1) }
  }
  my $isFile = $flag =~ /^--(body-file|notes-file|input)$/ || ($flag eq '-F' && !$isApi);
  my $isField = $isApi && $flag =~ /^(-f|-F|--field|--raw-field)$/;
  # Nothing that is sent as text. But what follows is no endpoint.
  my $isAside = $isApi && $flag =~ /^(-H|--header|-q|--jq|-t|--template|-p|--preview|--cache)$/;
  my $takes = $isFile || $isField || $isAside || $text{$flag} || $flag =~ /^(--repo|-R|--method|-X|--hostname)$/;
  if (!defined $value) {
    # Whether the next one belongs to it nobody knows here, but it is looked at in any case.
    next unless $takes && $at < $#ARGV;
    $value = $ARGV[++$at];
  }
  next if $isAside;
  if ($isFile) {
    push @files, [$at, $start, $value];
    $hasFields = 1;
  } elsif ($isField) {
    $hasFields = 1;
    if ($flag =~ /^(-F|--field)$/ && $value =~ /^([^=]*=\@)(.+)$/s) { push @files, [$at, $start . $1, $2] }
    else { push @texts, $value }
  } elsif ($flag =~ /^(--repo|-R)$/) { $target = $value }
  elsif ($flag =~ /^(--method|-X)$/) { $method = uc $value }
  elsif ($flag eq '--hostname') { $host = $value }
  elsif ($text{$flag}) { push @texts, $value }
  else { other($value, $at) }
}
$target //= $ENV{GH_REPO} || undef;

my $isGist = ($words[0] // '') eq 'gist';
if ($isApi) {
  pass() if ($method // ($hasFields ? 'POST' : 'GET')) eq 'GET';
  (my $endpoint = $words[1] // '') =~ s{^(https?://[^/]+)?/?(api/v3/)?}{};
  if ($endpoint =~ m{^gists\b}) { $isGist = 1 }
  elsif ($endpoint =~ m{^repos/([^/]+)/([^/?]+)}) {
    my ($owner, $name) = ($1, $2);
    $target = ($host ? "$host/" : '') . "$owner/$name" unless $owner =~ /^[:{]/;
  } else { pass() }
} else {
  pass() unless ($words[0] // '') =~ /^(issue|pr|release|gist)$/;
  pass() unless ($words[1] // '') =~ /^(create|new|edit|comment|review|close|reopen|merge)$/;
}

# Then gh reads it too.
push @files, [0, '', '-'] if join(' ', @words[0, 1]) =~ /^gist (create|new)$/ && !@files && !-t STDIN;
for (@files) {
  my ($at, $start, $file) = @$_;
  my $isInput = $file eq '-';
  my $from;
  if ($isInput) { $from = \*STDIN } else { open $from, '<', $file or next }
  # gh says itself that it can't read that.
  next if -d $from;
  my $begin = tell $from;
  my $text = do { local $/; <$from> } // '';
  if (-f $from) {
    # Under a name like /dev/stdin it is the very one that gh has, which would go on at its end.
    seek $from, $begin, 0;
  } else {
    # What can be read only once is handed on as a copy.
    my ($copy, $path) = tempfile();
    unlink $path;
    print $copy $text and $copy->flush or die "gh: $!\n";
    seek $copy, 0, 0;
    # Or it would be closed when gh takes over.
    fcntl $copy, F_SETFD, 0;
    if ($isInput) { open STDIN, '<&', $copy }
    else {
      push @main::kept, $copy;
      $given[$at] = $start . '/dev/fd/' . fileno $copy;
    }
  }
  # In JSON a line ends with a letter.
  $text =~ s/\\[nrt]/ /g if $isApi;
  $text =~ s/\\\//\//g if $isApi;
  push @texts, $text;
}

open my $names, '<', dirname($own) . '/names' or pass();
my $all = join "\n", @texts;
my @found;
for (<$names>) {
  chomp;
  my ($kind, $name, $repo) = split /\t/, $_, -1;
  push @found, [$kind, $name, $repo] if $all =~ /(?<![\w-])\Q$name\E(?![\w-])/i;
}
pass() unless @found;

my %seen;
sub look {
  my $repo = shift // '';
  return @{ $seen{$repo} } if $seen{$repo};
  my $pid = open my $said, '-|';
  if (!$pid) {
    open STDIN, '<', '/dev/null';
    open STDERR, '>', '/dev/null';
    $ENV{GH_PROMPT_DISABLED} = 1;
    exec { $gh } $gh, 'repo', 'view', ($repo eq '' ? () : $repo), '--json', 'visibility,nameWithOwner', '--jq',
      '.visibility + " " + .nameWithOwner';
    exit 1;
  }
  my $line = <$said> // '';
  close $said;
  chomp $line;
  $seen{$repo} = [split / /, $line];
  return @{ $seen{$repo} };
}
my ($visibility, $full) = $isGist ? ('PUBLIC') : look($target);
pass() if ($visibility // '') =~ /^(PRIVATE|INTERNAL)$/i;
# Its own name is no secret there, nor that of another public one.
my @told;
for my $one (@found) {
  my ($kind, undef, $repo) = @$one;
  if ($kind ne 'home' && $repo ne '') {
    my (undef, $its) = split /\//, $repo, 2;
    next if lc $its eq lc($full // '') || ((look($repo))[0] // '') =~ /^PUBLIC$/i;
  }
  push @told, $one;
}
pass() unless @told;

my (@projects, @what);
for my $one (@told) {
  my ($kind, $name) = @$one;
  if ($kind eq 'home') { push @what, "has \x{e2}\x{80}\x{9c}$name\x{e2}\x{80}\x{9d}, the user's home folder" }
  elsif (!grep { /(?<![\w-])\Q$name\E(?![\w-])/i } @projects) { push @projects, $name }
}
my $quoted = join ' and ', map { "\x{e2}\x{80}\x{9c}$_\x{e2}\x{80}\x{9d}" } @projects;
unshift @what, "names $quoted, " . (@projects > 1 ? 'private projects' : 'a private project') . ' of the user' if @projects;
my $where = $isGist ? 'Others can read a gist' : $visibility ? 'This repo is public' : 'Nobody could tell whether this repo is public';
print STDERR "Nothing was sent. $where, and the text " . join(', and ', @what)
  . ". Write it without that. If the user wants it in, they send it themselves.\n";
exit 1;
`
