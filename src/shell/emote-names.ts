// The emotes known in a message (ARCHITECTURE 4.7): the usual ones of Twitch, 7TV, BetterTTV and
// FrankerFaceZ, and those of the channels whose chat is open here. A sender names one and never says
// where its picture is, so a message has nobody's page ask for an address of the sender's choice.

import { inLine, ofChannels, picture, sourceOf, twitchSource, type Piece } from '../tools/emote-pictures'
import type { Added } from '../tools/twitch-chat-core'
import { el } from './ui'

// Each with its service (t Twitch, 7, b BetterTTV, f FrankerFaceZ), its number there and * if it moves.
// They are written out here, so nothing is asked of a service before one is used. What 7TV has for
// everybody would not do: in December each of those wears a red hat.
const WORDS = `
Kappa t25, PogChamp t305954156, LUL t425618, NotLikeThis t58765, ResidentSleeper t245, Kreygasm t41,
HeyGuys t30259, 4Head t354, SeemsGood t64138, WutFace t28087, DansGame t33, FailFish t360, SwiftRage t34,
Jebaited t114836, CoolStoryBob t123171, BabyRage t22639, PJSalt t36, MrDestructoid t28, VoHiYo t81274,
TheIlluminati t145315, Keepo t1902, EleGiggle t4339, BrokeBack t4057, OpieOP t100590, CoolCat t58127,
BloodTrail t69, KappaPride t55338, GivePLZ t112291, TakeNRG t112292, BlessRNG t153556, PunOko t160401,
CurseLit t116625, PopCorn t724216, GlitchCat t304486301, DoritosChip t102242, NomNom t90075,
catJAM 701F6MQ33FG000FFJ97ZB8MWV52*, ratJAM 701F6QV6G8R0000TEKRM6BFG0Z3*,
dogJAM 701F6V6J1RR0002K1FKHYTCPHF4*, RareParrot 701GB4XE3ZR000DKFRGM9Q1M7VS*,
PartyParrot 701F6Q93YK8000EQZ7QARQERNWC*, AlienDance 701GB2ZJFBG000DTBJYANG8XYFP*,
TeaTime 701F6ME8MDG0005TFYTWP1H854D*, GuitarTime 701F6MDM7380000WDA7ERT6VTFQ*,
PianoTime 701EZY9HFY8000CYST6006V20TD*, pepeD 701F2ZWD6CR000DSBG200DM9SGM*,
pepeJAM 701EZY967K0000CYST6006V20T8*, PepePls 701FAJSRS8000093YGWG35GMV60*,
peepoClap 701F6NET6G00009JYTB75QDKV1S*, peepoLeave 701G4ZGET1R0003SYTMXJ2SQCGP*,
peepoDJ 701FBS4X63R000AAZQB4F0E7SEB*, SadgeCry 701F6MMZW3R00012ZP6HJJ38G2E*,
blobDance 701F6MWBB8R000255K4X1KDFFY5*, catKISS 701F5VW2TKR0003RCV2Z6JBHCST*,
modCheck 701F6FTE8B80008E39HFFQJ7MWS*, NOPERS 701EZY51MDR000CYST6006V20T4*,
NODDERS 701F6MDFCSR0000WDA7ERT623YT*, BillyApprove 701GB2S7H7000018VJGJ4A9BMFS*,
FeelsRainMan 701EZPGBXMR0001DCZS00AD662R*, KEKBye 701F6VQ74BR0002CGDRZACCGFBY*,
EZ 701F9FS6EEG0006XXD6DX0K9Y04, Bedge 701F6MXJD8R000F76KNAAV5HDGD, KappaCool b560577560874de34757d2dc0,
ForeverAlone b54fa909b01e468494b85b542, GabeN b54fa90ba01e468494b85b543, DogChamp b5ffdf28dc96152314ad63960,
FireSpeed b566c9ff365dbbdab32ec0541, haHAA b555981336ba1901877765555, BibleThump f757384, OMEGALUL f128054,
Pog f210748, PogU f422810, PogO f556604, POGGERS f214129, POGGIES f257284, PagMan f517647,
PauseChamp f557676, WeirdChamp f421124, KEKW f381875, KEKWait f390750, LULW f139407, MEGALUL f419215,
FeelsGoodMan f109777, FeelsBadMan f33355, FeelsOkayMan f145947, FeelsStrongMan f64210,
FeelsAmazingMan f119883, FeelsBirthdayMan f52846, FeelsDankMan f536927, FeelsWeirdMan f131597,
FeelsOldMan f249125, FeelsSpecialMan f191854, monkaS f130762, monkaW f214681, monkaHmm f240746,
monkaEyes f268204, monkaGIGA f183221, monkaOMEGA f167431, monkaTOS f237857, monkaLaugh f408792,
monkaThink f201690, PepeHands f231552, PepeLaugh f64785, Pepega f243789, PepegaPhone f312720,
Pepepains f227992, PepoThink f174942, PepoG f218530, PepeLove f327463, peepoHappy f228449, peepoSad f230082,
peepoLove f250614, peepoHug f237403, peepoShy f448771, peepoClown f318914, peepoComfy f361733,
peepoBlanket f262458, peepoCheer f217349, peepoRun f334008, peepoPat f282166, peepoKiss f449983,
peepoWow f291850, peepoHey f493118, peepoNotes f423735, peepoEZ f225468, PeepoGlad f244322,
PeepoGiggle f302083, widepeepoHappy f270930, widepeepoSad f303899, widepeepoBlanket f337645, AYAYA f162146,
HYPERS f236895, COPIUM f563443, Copege f570228, COGGERS f250618, EZY f185890, Sadge f425196, Prayge f507766,
Susge f475175, Okayge f410314, Gladge f509860, Wokege f600212, Weirdge f411818, Starege f549113,
PressF f28798, YouDied f47399, HeavyBreathing f29990, Thonk f191246, Stonks f428011, NotStonks f495238,
ThisIsFine f67872, FacePalm f70179, SadCat f357348, CatPat f387222, CatThumbs f498084, CatBoo f25793,
CattoBlush f368152, ConfusedCat f438394, dogeKek f126684, CosmicBrain f181164, KermitTea f47945,
LennyFace f28491, PicardWTF f49640, SuchMeme f27825, 5Head f239504, 3Head f274406, DonoWall f508817,
LurkMode f38914, MutedMic f259189, pikachuS f298485, PikaShock f307201, GoodNight f75688, GoodMorning f75689,
ThankYou f45193`
/** Words of some language as well: these take a colon on each side. */
const MARKED = `
Clap 701F6NE9AER000CKKT9BSDYGT0J*, NOTED 701GEEHRQYG0006MCY6R6BPV3HB*, YEP 701F6PPENA80002RDNAW6F35V4X,
Stare 701FA0WRBM0000AD7Y8T9ZJEDXQ, Madge f510861, Clueless f652079, NOP f422040, HUH f660211, ICANT f569240,
LETSGO f469502, SHEESH f446564, BASED f439694, Bruh f294111, RIP f164177, WICKED f457124, GAMEOVER f26694,
Gigachad f354434`

function read(list: string): Map<string, Added> {
  return new Map(
    list
      .trim()
      .split(/,\s/)
      .map((x) => {
        const [, name, of, id, moves] = /^(\S+) (.)(\w+)(\*?)$/.exec(x)!
        const both = (at: (n: 1 | 2) => string) => [at(1), at(2)] as [string, string]
        if (of === 't') return [name, { name, src: twitchSource(id) }]
        if (of === 'f') return [name, { name, src: both((n) => `https://cdn.frankerfacez.com/emote/${id}/${n}`) }]
        const at = (kind: string) =>
          both((n) => (of === '7' ? `https://cdn.7tv.app/emote/${id}/${n}x${kind && '_static'}.webp` : `https://cdn.betterttv.net/emote/${id}/${kind}${n}x.webp`))
        return [name, { name, src: at(''), ...(moves ? { still: at('static/') } : {}) }]
      }),
  )
}
const words = read(WORDS)
const marked = read(MARKED)

const channels = (name: string) => [...ofChannels].map((x) => x.get(name)).find(Boolean)
// A channel calls its emotes what it likes, "No" and "cat" included.
const ownWord = (name: string) => words.has(name) || (!marked.has(name) && /[\p{Ll}\d]\p{Lu}/u.test(name))
/** The emote a word stands for. One that everybody knows goes before a channel's of that name, so that
 *  the people of a room see the same. */
function emoteOf(word: string): Added | undefined {
  const [, name] = /^:([^\s:]+):$/.exec(word) ?? []
  if (name) return words.get(name) ?? marked.get(name) ?? channels(name)
  return words.get(word) ?? (ownWord(word) ? channels(word) : undefined)
}
/** How `name` is written in a message. */
export const written = (name: string) => (ownWord(name) ? name : `:${name}:`)

/** A message of pictures alone, hundreds of them moving, is a way to slow everybody down. */
const MOST = 50

/** `text` with its emotes as pictures, or null when it has none. Read back it is the same, letter by
 *  letter: the word stays in it, unseen, for whoever copies the message or has it read out. */
export function withEmotes(text: string): (Node | string)[] | null {
  let left = MOST
  const parts: Piece[] = []
  for (const word of text.split(/(\s+)/)) {
    const x = left ? emoteOf(word) : undefined
    const last = parts.at(-1)
    if (x) {
      left--
      const img = picture(x.name, sourceOf(x), { alt: '', class: x.over ? 'over' : '' })
      const name = el('span', { class: 'emote-name', text: word })
      img.addEventListener('error', () => (img.remove(), name.classList.remove('emote-name')))
      parts.push({ nodes: [img, name], over: x.over })
    } else if (typeof last === 'string') parts[parts.length - 1] = last + word
    else if (word) parts.push(word)
  }
  return left === MOST ? null : inLine(parts)
}

/** The ones whose name, or a part of it that starts with a capital, begins with `typed`. */
export function named(typed: string, most: number): Added[] {
  const begins = new RegExp(`^${typed}`, 'iu')
  const part = new RegExp(`${typed[0].toUpperCase()}${typed.slice(1)}`, 'u')
  const all = [...new Map([...[...ofChannels].flatMap((x) => [...x]), ...marked, ...words]).values()].filter((x) => !x.over)
  const rank = (x: Added) => (begins.test(x.name) ? 0 : part.test(x.name) || x.name.toLowerCase().endsWith(typed.toLowerCase()) ? 1 : 2)
  return all
    .map((x) => ({ x, r: rank(x) }))
    .filter(({ r }) => r < 2)
    .sort((a, b) => a.r - b.r || a.x.name.length - b.x.name.length)
    .slice(0, most)
    .map(({ x }) => x)
}
