#!/usr/bin/env node
/**
 * Standalone zero-dependency showcase mock server for Crate (http://127.0.0.1:48120).
 *
 * Serves a 100% generic mainstream record collection with verified public Deezer
 * HTTPS artwork URLs, RFC 6455 WebSocket handshake, Range-capable silent MP3 audio
 * streams for Now Playing captures, balanced Mastering FFT forensics spectra, and
 * realistic grouped Downloads state. Never touches local disk music libraries.
 *
 * Usage:
 *   node scripts/showcase-mock.mjs
 *   PORT=48120 node scripts/showcase-mock.mjs
 */

import crypto from 'node:crypto';
import http from 'node:http';
import { URL } from 'node:url';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 48120);
const LIBRARY_ROOT = '/Users/alex/Music';
const SHOWCASE_VERSION = '2.5.1';

const DATA = {
  "artists": {
    "Daft Punk": {
      "deezerId": "27",
      "img": "https://cdn-images.dzcdn.net/images/artist/638e69b9caaf9f9f3f8826febea7b543/1000x1000-000000-80-0-0.jpg",
      "status": 200
    },
    "Tame Impala": {
      "deezerId": "134790",
      "img": "https://cdn-images.dzcdn.net/images/artist/879015e713cc6ad6ffaeec154c027505/1000x1000-000000-80-0-0.jpg",
      "status": 200
    },
    "Radiohead": {
      "deezerId": "399",
      "img": "https://cdn-images.dzcdn.net/images/artist/0d58cfbc90f2e776608bcdc0c45a4711/1000x1000-000000-80-0-0.jpg",
      "status": 200
    },
    "Kendrick Lamar": {
      "deezerId": "525046",
      "img": "https://cdn-images.dzcdn.net/images/artist/be0a7c550567f4af0ed202d7235b74d6/1000x1000-000000-80-0-0.jpg",
      "status": 200
    },
    "Frank Ocean": {
      "deezerId": "1350335",
      "img": "https://cdn-images.dzcdn.net/images/artist/882155c08dc31d6464d6d580083c968c/1000x1000-000000-80-0-0.jpg",
      "status": 200
    },
    "Fleetwood Mac": {
      "deezerId": "169",
      "img": "https://cdn-images.dzcdn.net/images/artist/ef23278cf3a67a3ca8404ddaa38699d4/1000x1000-000000-80-0-0.jpg",
      "status": 200
    },
    "Sade": {
      "deezerId": "202",
      "img": "https://cdn-images.dzcdn.net/images/artist/61ef9f8e27a31325d45f8623fe3000c6/1000x1000-000000-80-0-0.jpg",
      "status": 200
    },
    "Miles Davis": {
      "deezerId": "1910",
      "img": "https://cdn-images.dzcdn.net/images/artist/8d13c0527064ba50cf0d0873f4f574dc/1000x1000-000000-80-0-0.jpg",
      "status": 200
    },
    "Gorillaz": {
      "deezerId": "14",
      "img": "https://cdn-images.dzcdn.net/images/artist/ebbb1c133ed0220c714b9ed5d254561f/1000x1000-000000-80-0-0.jpg",
      "status": 200
    },
    "Nujabes": {
      "deezerId": "1978",
      "img": "https://cdn-images.dzcdn.net/images/artist/66061639b73edb7a01e8de7a1990eaa2/1000x1000-000000-80-0-0.jpg",
      "status": 200
    },
    "Pink Floyd": {
      "deezerId": "860",
      "img": "https://cdn-images.dzcdn.net/images/artist/0aaad29662a33e33350f999d6b26e517/1000x1000-000000-80-0-0.jpg",
      "status": 200
    }
  },
  "albums": {
    "Daft Punk :: Random Access Memories": {
      "deezerId": "6575789",
      "title": "Random Access Memories",
      "artist": "Daft Punk",
      "artistId": "27",
      "releaseDate": "2013-05-17",
      "releaseYear": 2013,
      "nbTracks": 13,
      "cover": "https://cdn-images.dzcdn.net/images/cover/311bba0fc112d15f72c8b5a65f0456c1/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "67238728",
          "title": "Give Life Back to Music",
          "artist": "Daft Punk",
          "durationMs": 274000,
          "trackNumber": 1
        },
        {
          "id": "67238729",
          "title": "The Game of Love",
          "artist": "Daft Punk",
          "durationMs": 321000,
          "trackNumber": 2
        },
        {
          "id": "67238730",
          "title": "Giorgio by Moroder",
          "artist": "Daft Punk",
          "durationMs": 544000,
          "trackNumber": 3
        },
        {
          "id": "67238731",
          "title": "Within",
          "artist": "Daft Punk",
          "durationMs": 228000,
          "trackNumber": 4
        },
        {
          "id": "67238732",
          "title": "Instant Crush (feat. Julian Casablancas)",
          "artist": "Daft Punk",
          "durationMs": 337000,
          "trackNumber": 5
        },
        {
          "id": "67238733",
          "title": "Lose Yourself to Dance (feat. Pharrell Williams)",
          "artist": "Daft Punk",
          "durationMs": 353000,
          "trackNumber": 6
        },
        {
          "id": "67238734",
          "title": "Touch (feat. Paul Williams)",
          "artist": "Daft Punk",
          "durationMs": 498000,
          "trackNumber": 7
        },
        {
          "id": "67238735",
          "title": "Get Lucky (feat. Pharrell Williams and Nile Rodgers)",
          "artist": "Daft Punk",
          "durationMs": 367000,
          "trackNumber": 8
        },
        {
          "id": "67238736",
          "title": "Beyond",
          "artist": "Daft Punk",
          "durationMs": 290000,
          "trackNumber": 9
        },
        {
          "id": "67238737",
          "title": "Motherboard",
          "artist": "Daft Punk",
          "durationMs": 341000,
          "trackNumber": 10
        },
        {
          "id": "67238738",
          "title": "Fragments of Time (feat. Todd Edwards)",
          "artist": "Daft Punk",
          "durationMs": 279000,
          "trackNumber": 11
        },
        {
          "id": "67238739",
          "title": "Doin' it Right (feat. Panda Bear)",
          "artist": "Daft Punk",
          "durationMs": 251000,
          "trackNumber": 12
        },
        {
          "id": "67238740",
          "title": "Contact",
          "artist": "Daft Punk",
          "durationMs": 381000,
          "trackNumber": 13
        }
      ]
    },
    "Daft Punk :: Discovery": {
      "deezerId": "302127",
      "title": "Discovery",
      "artist": "Daft Punk",
      "artistId": "27",
      "releaseDate": "2001-03-07",
      "releaseYear": 2001,
      "nbTracks": 14,
      "cover": "https://cdn-images.dzcdn.net/images/cover/5718f7c81c27e0b2417e2a4c45224f8a/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "3135553",
          "title": "One More Time",
          "artist": "Daft Punk",
          "durationMs": 320000,
          "trackNumber": 1
        },
        {
          "id": "3135554",
          "title": "Aerodynamic",
          "artist": "Daft Punk",
          "durationMs": 212000,
          "trackNumber": 2
        },
        {
          "id": "3135555",
          "title": "Digital Love",
          "artist": "Daft Punk",
          "durationMs": 301000,
          "trackNumber": 3
        },
        {
          "id": "3135556",
          "title": "Harder, Better, Faster, Stronger",
          "artist": "Daft Punk",
          "durationMs": 226000,
          "trackNumber": 4
        },
        {
          "id": "3135557",
          "title": "Crescendolls",
          "artist": "Daft Punk",
          "durationMs": 211000,
          "trackNumber": 5
        },
        {
          "id": "3135558",
          "title": "Nightvision",
          "artist": "Daft Punk",
          "durationMs": 104000,
          "trackNumber": 6
        },
        {
          "id": "3135559",
          "title": "Superheroes",
          "artist": "Daft Punk",
          "durationMs": 237000,
          "trackNumber": 7
        },
        {
          "id": "3135560",
          "title": "High Life",
          "artist": "Daft Punk",
          "durationMs": 201000,
          "trackNumber": 8
        },
        {
          "id": "3135561",
          "title": "Something About Us",
          "artist": "Daft Punk",
          "durationMs": 232000,
          "trackNumber": 9
        },
        {
          "id": "3135562",
          "title": "Voyager",
          "artist": "Daft Punk",
          "durationMs": 227000,
          "trackNumber": 10
        },
        {
          "id": "3135563",
          "title": "Veridis Quo",
          "artist": "Daft Punk",
          "durationMs": 345000,
          "trackNumber": 11
        },
        {
          "id": "3135564",
          "title": "Short Circuit",
          "artist": "Daft Punk",
          "durationMs": 206000,
          "trackNumber": 12
        },
        {
          "id": "3135565",
          "title": "Face to Face",
          "artist": "Daft Punk",
          "durationMs": 240000,
          "trackNumber": 13
        },
        {
          "id": "3135566",
          "title": "Too Long",
          "artist": "Daft Punk",
          "durationMs": 600000,
          "trackNumber": 14
        }
      ]
    },
    "Tame Impala :: Currents": {
      "deezerId": "10709540",
      "title": "Currents",
      "artist": "Tame Impala",
      "artistId": "134790",
      "releaseDate": "2015-07-17",
      "releaseYear": 2015,
      "nbTracks": 13,
      "cover": "https://cdn-images.dzcdn.net/images/cover/de5b9b704cd4ec36f8bf49beb3e17ba2/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "103052650",
          "title": "Let It Happen",
          "artist": "Tame Impala",
          "durationMs": 469000,
          "trackNumber": 1
        },
        {
          "id": "103052652",
          "title": "Nangs",
          "artist": "Tame Impala",
          "durationMs": 106000,
          "trackNumber": 2
        },
        {
          "id": "103052654",
          "title": "The Moment",
          "artist": "Tame Impala",
          "durationMs": 255000,
          "trackNumber": 3
        },
        {
          "id": "103052656",
          "title": "Yes I'm Changing",
          "artist": "Tame Impala",
          "durationMs": 270000,
          "trackNumber": 4
        },
        {
          "id": "103052658",
          "title": "Eventually",
          "artist": "Tame Impala",
          "durationMs": 319000,
          "trackNumber": 5
        },
        {
          "id": "103052660",
          "title": "Gossip",
          "artist": "Tame Impala",
          "durationMs": 55000,
          "trackNumber": 6
        },
        {
          "id": "103052662",
          "title": "The Less I Know The Better",
          "artist": "Tame Impala",
          "durationMs": 217000,
          "trackNumber": 7
        },
        {
          "id": "103052664",
          "title": "Past Life",
          "artist": "Tame Impala",
          "durationMs": 227000,
          "trackNumber": 8
        },
        {
          "id": "103052666",
          "title": "Disciples",
          "artist": "Tame Impala",
          "durationMs": 106000,
          "trackNumber": 9
        },
        {
          "id": "103052668",
          "title": "'Cause I'm A Man",
          "artist": "Tame Impala",
          "durationMs": 243000,
          "trackNumber": 10
        },
        {
          "id": "103052670",
          "title": "Reality In Motion",
          "artist": "Tame Impala",
          "durationMs": 251000,
          "trackNumber": 11
        },
        {
          "id": "103052672",
          "title": "Love/Paranoia",
          "artist": "Tame Impala",
          "durationMs": 184000,
          "trackNumber": 12
        },
        {
          "id": "103052674",
          "title": "New Person, Same Old Mistakes",
          "artist": "Tame Impala",
          "durationMs": 362000,
          "trackNumber": 13
        }
      ]
    },
    "Radiohead :: In Rainbows": {
      "deezerId": "14880659",
      "title": "In Rainbows",
      "artist": "Radiohead",
      "artistId": "399",
      "releaseDate": "2007-12-28",
      "releaseYear": 2007,
      "nbTracks": 10,
      "cover": "https://cdn-images.dzcdn.net/images/cover/a175af9b7d329bc678cb4d26fc13d6de/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "138546803",
          "title": "15 Step",
          "artist": "Radiohead",
          "durationMs": 237000,
          "trackNumber": 1
        },
        {
          "id": "138546805",
          "title": "Bodysnatchers",
          "artist": "Radiohead",
          "durationMs": 242000,
          "trackNumber": 2
        },
        {
          "id": "138546807",
          "title": "Nude",
          "artist": "Radiohead",
          "durationMs": 255000,
          "trackNumber": 3
        },
        {
          "id": "138546809",
          "title": "Weird Fishes / Arpeggi",
          "artist": "Radiohead",
          "durationMs": 318000,
          "trackNumber": 4
        },
        {
          "id": "138546811",
          "title": "All I Need",
          "artist": "Radiohead",
          "durationMs": 228000,
          "trackNumber": 5
        },
        {
          "id": "138546813",
          "title": "Faust Arp",
          "artist": "Radiohead",
          "durationMs": 129000,
          "trackNumber": 6
        },
        {
          "id": "138546815",
          "title": "Reckoner",
          "artist": "Radiohead",
          "durationMs": 290000,
          "trackNumber": 7
        },
        {
          "id": "138546817",
          "title": "House Of Cards",
          "artist": "Radiohead",
          "durationMs": 328000,
          "trackNumber": 8
        },
        {
          "id": "138546819",
          "title": "Jigsaw Falling Into Place",
          "artist": "Radiohead",
          "durationMs": 248000,
          "trackNumber": 9
        },
        {
          "id": "138546821",
          "title": "Videotape",
          "artist": "Radiohead",
          "durationMs": 279000,
          "trackNumber": 10
        }
      ]
    },
    "Radiohead :: OK Computer": {
      "deezerId": "14879699",
      "title": "OK Computer",
      "artist": "Radiohead",
      "artistId": "399",
      "releaseDate": "1997-06-17",
      "releaseYear": 1997,
      "nbTracks": 12,
      "cover": "https://cdn-images.dzcdn.net/images/cover/05a186e0a859a36f9cd51cdae2158fe1/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "138539971",
          "title": "Airbag",
          "artist": "Radiohead",
          "durationMs": 287000,
          "trackNumber": 1
        },
        {
          "id": "138539973",
          "title": "Paranoid Android",
          "artist": "Radiohead",
          "durationMs": 387000,
          "trackNumber": 2
        },
        {
          "id": "138539975",
          "title": "Subterranean Homesick Alien",
          "artist": "Radiohead",
          "durationMs": 267000,
          "trackNumber": 3
        },
        {
          "id": "138539977",
          "title": "Exit Music (For A Film)",
          "artist": "Radiohead",
          "durationMs": 267000,
          "trackNumber": 4
        },
        {
          "id": "138539979",
          "title": "Let Down",
          "artist": "Radiohead",
          "durationMs": 299000,
          "trackNumber": 5
        },
        {
          "id": "138539981",
          "title": "Karma Police",
          "artist": "Radiohead",
          "durationMs": 264000,
          "trackNumber": 6
        },
        {
          "id": "138539983",
          "title": "Fitter Happier",
          "artist": "Radiohead",
          "durationMs": 117000,
          "trackNumber": 7
        },
        {
          "id": "138539985",
          "title": "Electioneering",
          "artist": "Radiohead",
          "durationMs": 230000,
          "trackNumber": 8
        },
        {
          "id": "138539987",
          "title": "Climbing Up the Walls",
          "artist": "Radiohead",
          "durationMs": 285000,
          "trackNumber": 9
        },
        {
          "id": "138539989",
          "title": "No Surprises",
          "artist": "Radiohead",
          "durationMs": 229000,
          "trackNumber": 10
        },
        {
          "id": "138539991",
          "title": "Lucky",
          "artist": "Radiohead",
          "durationMs": 258000,
          "trackNumber": 11
        },
        {
          "id": "138539993",
          "title": "The Tourist",
          "artist": "Radiohead",
          "durationMs": 326000,
          "trackNumber": 12
        }
      ]
    },
    "Kendrick Lamar :: To Pimp a Butterfly": {
      "deezerId": "9896728",
      "title": "To Pimp a Butterfly",
      "artist": "Kendrick Lamar",
      "artistId": "525046",
      "releaseDate": "2015-03-16",
      "releaseYear": 2015,
      "nbTracks": 16,
      "cover": "https://cdn-images.dzcdn.net/images/cover/00dd0da365a94b1829302d6b7fec70e6/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "97206056",
          "title": "Wesley's Theory",
          "artist": "Kendrick Lamar",
          "durationMs": 287000,
          "trackNumber": 1
        },
        {
          "id": "97206058",
          "title": "For Free? (Interlude)",
          "artist": "Kendrick Lamar",
          "durationMs": 131000,
          "trackNumber": 2
        },
        {
          "id": "97206060",
          "title": "King Kunta",
          "artist": "Kendrick Lamar",
          "durationMs": 235000,
          "trackNumber": 3
        },
        {
          "id": "97206062",
          "title": "Institutionalized",
          "artist": "Kendrick Lamar",
          "durationMs": 271000,
          "trackNumber": 4
        },
        {
          "id": "97206064",
          "title": "These Walls",
          "artist": "Kendrick Lamar",
          "durationMs": 301000,
          "trackNumber": 5
        },
        {
          "id": "97206066",
          "title": "u",
          "artist": "Kendrick Lamar",
          "durationMs": 268000,
          "trackNumber": 6
        },
        {
          "id": "97206068",
          "title": "Alright",
          "artist": "Kendrick Lamar",
          "durationMs": 219000,
          "trackNumber": 7
        },
        {
          "id": "97206070",
          "title": "For Sale? (Interlude)",
          "artist": "Kendrick Lamar",
          "durationMs": 292000,
          "trackNumber": 8
        },
        {
          "id": "97206072",
          "title": "Momma",
          "artist": "Kendrick Lamar",
          "durationMs": 283000,
          "trackNumber": 9
        },
        {
          "id": "97206074",
          "title": "Hood Politics",
          "artist": "Kendrick Lamar",
          "durationMs": 293000,
          "trackNumber": 10
        },
        {
          "id": "97206076",
          "title": "How Much A Dollar Cost",
          "artist": "Kendrick Lamar",
          "durationMs": 262000,
          "trackNumber": 11
        },
        {
          "id": "97206078",
          "title": "Complexion (A Zulu Love)",
          "artist": "Kendrick Lamar",
          "durationMs": 263000,
          "trackNumber": 12
        },
        {
          "id": "97206080",
          "title": "The Blacker The Berry",
          "artist": "Kendrick Lamar",
          "durationMs": 331000,
          "trackNumber": 13
        },
        {
          "id": "97206082",
          "title": "You Ain't Gotta Lie (Momma Said)",
          "artist": "Kendrick Lamar",
          "durationMs": 242000,
          "trackNumber": 14
        },
        {
          "id": "97206084",
          "title": "i",
          "artist": "Kendrick Lamar",
          "durationMs": 336000,
          "trackNumber": 15
        },
        {
          "id": "97206086",
          "title": "Mortal Man",
          "artist": "Kendrick Lamar",
          "durationMs": 727000,
          "trackNumber": 16
        }
      ]
    },
    "Kendrick Lamar :: good kid, m.A.A.d city": {
      "deezerId": "6639397",
      "title": "good kid, m.A.A.d city",
      "artist": "Kendrick Lamar",
      "artistId": "525046",
      "releaseDate": "2012-10-22",
      "releaseYear": 2012,
      "nbTracks": 14,
      "cover": "https://cdn-images.dzcdn.net/images/cover/beaffccb372735044f4b8252b0cd9c2b/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "67814844",
          "title": "Sherane a.k.a Master Splinter’s Daughter",
          "artist": "Kendrick Lamar",
          "durationMs": 273000,
          "trackNumber": 1
        },
        {
          "id": "67814845",
          "title": "Bitch, Don’t Kill My Vibe",
          "artist": "Kendrick Lamar",
          "durationMs": 311000,
          "trackNumber": 2
        },
        {
          "id": "67814846",
          "title": "Backseat Freestyle",
          "artist": "Kendrick Lamar",
          "durationMs": 213000,
          "trackNumber": 3
        },
        {
          "id": "67814847",
          "title": "The Art of Peer Pressure",
          "artist": "Kendrick Lamar",
          "durationMs": 325000,
          "trackNumber": 4
        },
        {
          "id": "67814848",
          "title": "Money Trees",
          "artist": "Kendrick Lamar",
          "durationMs": 387000,
          "trackNumber": 5
        },
        {
          "id": "67814849",
          "title": "Poetic Justice",
          "artist": "Kendrick Lamar",
          "durationMs": 300000,
          "trackNumber": 6
        },
        {
          "id": "67814850",
          "title": "good kid",
          "artist": "Kendrick Lamar",
          "durationMs": 214000,
          "trackNumber": 7
        },
        {
          "id": "67814851",
          "title": "m.A.A.d city",
          "artist": "Kendrick Lamar",
          "durationMs": 350000,
          "trackNumber": 8
        },
        {
          "id": "67814852",
          "title": "Swimming Pools (Drank) (Extended Version)",
          "artist": "Kendrick Lamar",
          "durationMs": 314000,
          "trackNumber": 9
        },
        {
          "id": "67814853",
          "title": "Sing About Me, I'm Dying Of Thirst",
          "artist": "Kendrick Lamar",
          "durationMs": 724000,
          "trackNumber": 10
        },
        {
          "id": "67814854",
          "title": "Real",
          "artist": "Kendrick Lamar",
          "durationMs": 443000,
          "trackNumber": 11
        },
        {
          "id": "67814855",
          "title": "Compton",
          "artist": "Kendrick Lamar",
          "durationMs": 248000,
          "trackNumber": 12
        },
        {
          "id": "67814856",
          "title": "Bitch, Don’t Kill My Vibe (Remix)",
          "artist": "Kendrick Lamar",
          "durationMs": 278000,
          "trackNumber": 13
        },
        {
          "id": "67814857",
          "title": "Bitch, Don’t Kill My Vibe (International Remix / Explicit Version)",
          "artist": "Kendrick Lamar",
          "durationMs": 307000,
          "trackNumber": 14
        }
      ]
    },
    "Frank Ocean :: Blonde": {
      "deezerId": "344137457",
      "title": "Blonde",
      "artist": "Frank Ocean",
      "artistId": "1350335",
      "releaseDate": "2016-08-20",
      "releaseYear": 2016,
      "nbTracks": 17,
      "cover": "https://cdn-images.dzcdn.net/images/cover/aa7e6de00b0810f5051aa60b489f58d8/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "1856864477",
          "title": "Nikes",
          "artist": "Frank Ocean",
          "durationMs": 314000,
          "trackNumber": 1
        },
        {
          "id": "1856864487",
          "title": "Ivy",
          "artist": "Frank Ocean",
          "durationMs": 249000,
          "trackNumber": 2
        },
        {
          "id": "1856864497",
          "title": "Pink + White",
          "artist": "Frank Ocean",
          "durationMs": 184000,
          "trackNumber": 3
        },
        {
          "id": "1856864507",
          "title": "Be Yourself",
          "artist": "Frank Ocean",
          "durationMs": 86000,
          "trackNumber": 4
        },
        {
          "id": "1856864517",
          "title": "Solo",
          "artist": "Frank Ocean",
          "durationMs": 257000,
          "trackNumber": 5
        },
        {
          "id": "1856864527",
          "title": "Skyline To",
          "artist": "Frank Ocean",
          "durationMs": 184000,
          "trackNumber": 6
        },
        {
          "id": "1856864537",
          "title": "Self Control",
          "artist": "Frank Ocean",
          "durationMs": 249000,
          "trackNumber": 7
        },
        {
          "id": "1856864547",
          "title": "Good Guy",
          "artist": "Frank Ocean",
          "durationMs": 66000,
          "trackNumber": 8
        },
        {
          "id": "1856864557",
          "title": "Nights",
          "artist": "Frank Ocean",
          "durationMs": 307000,
          "trackNumber": 9
        },
        {
          "id": "1856864567",
          "title": "Solo (Reprise)",
          "artist": "Frank Ocean",
          "durationMs": 78000,
          "trackNumber": 10
        },
        {
          "id": "1856864577",
          "title": "Pretty Sweet",
          "artist": "Frank Ocean",
          "durationMs": 158000,
          "trackNumber": 11
        },
        {
          "id": "1856864587",
          "title": "Facebook Story",
          "artist": "Frank Ocean",
          "durationMs": 68000,
          "trackNumber": 12
        },
        {
          "id": "1856864597",
          "title": "Close to You",
          "artist": "Frank Ocean",
          "durationMs": 85000,
          "trackNumber": 13
        },
        {
          "id": "1856864607",
          "title": "White Ferrari",
          "artist": "Frank Ocean",
          "durationMs": 248000,
          "trackNumber": 14
        },
        {
          "id": "1856864617",
          "title": "Seigfried",
          "artist": "Frank Ocean",
          "durationMs": 334000,
          "trackNumber": 15
        },
        {
          "id": "1856864627",
          "title": "Godspeed",
          "artist": "Frank Ocean",
          "durationMs": 177000,
          "trackNumber": 16
        },
        {
          "id": "1856864637",
          "title": "Futura Free",
          "artist": "Frank Ocean",
          "durationMs": 564000,
          "trackNumber": 17
        }
      ]
    },
    "Fleetwood Mac :: Rumours": {
      "deezerId": "6237061",
      "title": "Rumours",
      "artist": "Fleetwood Mac",
      "artistId": "169",
      "releaseDate": "1977-02-04",
      "releaseYear": 1977,
      "nbTracks": 11,
      "cover": "https://cdn-images.dzcdn.net/images/cover/9732751ce91d786dcf30069853697078/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "63480986",
          "title": "Second Hand News (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 176000,
          "trackNumber": 1
        },
        {
          "id": "63480987",
          "title": "Dreams (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 257000,
          "trackNumber": 2
        },
        {
          "id": "63480988",
          "title": "Never Going Back Again (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 134000,
          "trackNumber": 3
        },
        {
          "id": "63480989",
          "title": "Don't Stop (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 193000,
          "trackNumber": 4
        },
        {
          "id": "63480990",
          "title": "Go Your Own Way (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 223000,
          "trackNumber": 5
        },
        {
          "id": "63480991",
          "title": "Songbird (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 200000,
          "trackNumber": 6
        },
        {
          "id": "63480992",
          "title": "The Chain (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 268000,
          "trackNumber": 7
        },
        {
          "id": "63480993",
          "title": "You Make Loving Fun (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 213000,
          "trackNumber": 8
        },
        {
          "id": "63480994",
          "title": "I Don't Want to Know (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 196000,
          "trackNumber": 9
        },
        {
          "id": "63480995",
          "title": "Oh Daddy (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 236000,
          "trackNumber": 10
        },
        {
          "id": "63480996",
          "title": "Gold Dust Woman (2004 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 295000,
          "trackNumber": 11
        }
      ]
    },
    "Sade :: Love Deluxe": {
      "deezerId": "162461132",
      "title": "Love Deluxe",
      "artist": "Sade",
      "artistId": "202",
      "releaseDate": "1992-10-26",
      "releaseYear": 1992,
      "nbTracks": 9,
      "cover": "https://cdn-images.dzcdn.net/images/cover/975b8e921822b6e01de1663ef02cee08/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "1030607532",
          "title": "No Ordinary Love",
          "artist": "Sade",
          "durationMs": 440000,
          "trackNumber": 1
        },
        {
          "id": "1030607542",
          "title": "Feel No Pain",
          "artist": "Sade",
          "durationMs": 308000,
          "trackNumber": 2
        },
        {
          "id": "1030607552",
          "title": "I Couldn't Love You More",
          "artist": "Sade",
          "durationMs": 227000,
          "trackNumber": 3
        },
        {
          "id": "1030607562",
          "title": "Like a Tattoo",
          "artist": "Sade",
          "durationMs": 217000,
          "trackNumber": 4
        },
        {
          "id": "1030607572",
          "title": "Kiss of Life",
          "artist": "Sade",
          "durationMs": 349000,
          "trackNumber": 5
        },
        {
          "id": "1030607582",
          "title": "Cherish the Day",
          "artist": "Sade",
          "durationMs": 333000,
          "trackNumber": 6
        },
        {
          "id": "1030607592",
          "title": "Pearls",
          "artist": "Sade",
          "durationMs": 273000,
          "trackNumber": 7
        },
        {
          "id": "1030607602",
          "title": "Bullet Proof Soul",
          "artist": "Sade",
          "durationMs": 324000,
          "trackNumber": 8
        },
        {
          "id": "1030607612",
          "title": "Mermaid",
          "artist": "Sade",
          "durationMs": 257000,
          "trackNumber": 9
        }
      ]
    },
    "Miles Davis :: Kind of Blue": {
      "deezerId": "1441464",
      "title": "Kind of Blue",
      "artist": "Miles Davis",
      "artistId": "1910",
      "releaseDate": "1959-08-17",
      "releaseYear": 1959,
      "nbTracks": 5,
      "cover": "https://cdn-images.dzcdn.net/images/cover/88aec77a2c4a8ed8dd3c709a9fe418bc/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "15599529",
          "title": "So What (feat. John Coltrane, Cannonball Adderley & Bill Evans)",
          "artist": "Miles Davis",
          "durationMs": 562000,
          "trackNumber": 1
        },
        {
          "id": "15600317",
          "title": "Freddie Freeloader (feat. John Coltrane, Cannonball Adderley, Wynton Kelly & Paul Chambers)",
          "artist": "Miles Davis",
          "durationMs": 586000,
          "trackNumber": 2
        },
        {
          "id": "15600318",
          "title": "Blue in Green (feat. John Coltrane & Bill Evans)",
          "artist": "Miles Davis",
          "durationMs": 337000,
          "trackNumber": 3
        },
        {
          "id": "15600319",
          "title": "All Blues (feat. John Coltrane, Cannonball Adderley & Bill Evans)",
          "artist": "Miles Davis",
          "durationMs": 693000,
          "trackNumber": 4
        },
        {
          "id": "15600320",
          "title": "Flamenco Sketches (feat. John Coltrane, Cannonball Adderley & Bill Evans)",
          "artist": "Miles Davis",
          "durationMs": 566000,
          "trackNumber": 5
        }
      ]
    },
    "Gorillaz :: Demon Days": {
      "deezerId": "301752",
      "title": "Demon Days",
      "artist": "Gorillaz",
      "artistId": "14",
      "releaseDate": "2005-05-23",
      "releaseYear": 2005,
      "nbTracks": 15,
      "cover": "https://cdn-images.dzcdn.net/images/cover/3dc29a565149240729afc08e1f251b46/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "3129402",
          "title": "Intro",
          "artist": "Gorillaz",
          "durationMs": 67000,
          "trackNumber": 1
        },
        {
          "id": "3129403",
          "title": "Last Living Souls",
          "artist": "Gorillaz",
          "durationMs": 195000,
          "trackNumber": 2
        },
        {
          "id": "3129404",
          "title": "Kids with Guns",
          "artist": "Gorillaz",
          "durationMs": 225000,
          "trackNumber": 3
        },
        {
          "id": "3129405",
          "title": "O Green World",
          "artist": "Gorillaz",
          "durationMs": 275000,
          "trackNumber": 4
        },
        {
          "id": "3129406",
          "title": "Dirty Harry (feat. Bootie Brown)",
          "artist": "Gorillaz",
          "durationMs": 230000,
          "trackNumber": 5
        },
        {
          "id": "3129407",
          "title": "Feel Good Inc.",
          "artist": "Gorillaz",
          "durationMs": 222000,
          "trackNumber": 6
        },
        {
          "id": "3129408",
          "title": "El Mañana",
          "artist": "Gorillaz",
          "durationMs": 236000,
          "trackNumber": 7
        },
        {
          "id": "3129409",
          "title": "Every Planet We Reach Is Dead",
          "artist": "Gorillaz",
          "durationMs": 295000,
          "trackNumber": 8
        },
        {
          "id": "3129410",
          "title": "November Has Come",
          "artist": "Gorillaz",
          "durationMs": 165000,
          "trackNumber": 9
        },
        {
          "id": "3129411",
          "title": "All Alone",
          "artist": "Gorillaz",
          "durationMs": 213000,
          "trackNumber": 10
        },
        {
          "id": "3129412",
          "title": "White Light",
          "artist": "Gorillaz",
          "durationMs": 133000,
          "trackNumber": 11
        },
        {
          "id": "3129413",
          "title": "DARE (feat. Shaun Ryder & Roses Gabor)",
          "artist": "Gorillaz",
          "durationMs": 245000,
          "trackNumber": 12
        },
        {
          "id": "3129414",
          "title": "Fire Coming out of the Monkey's Head",
          "artist": "Gorillaz",
          "durationMs": 199000,
          "trackNumber": 13
        },
        {
          "id": "3129415",
          "title": "Don't Get Lost in Heaven",
          "artist": "Gorillaz",
          "durationMs": 131000,
          "trackNumber": 14
        },
        {
          "id": "3129416",
          "title": "Demon Days",
          "artist": "Gorillaz",
          "durationMs": 268000,
          "trackNumber": 15
        }
      ]
    },
    "Nujabes :: Modal Soul": {
      "deezerId": "584380342",
      "title": "Modal Soul",
      "artist": "Nujabes",
      "artistId": "1978",
      "releaseDate": "2005-11-11",
      "releaseYear": 2005,
      "nbTracks": 14,
      "cover": "https://cdn-images.dzcdn.net/images/cover/df84078a237cfcc1632b2e1e3796b9c6/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "2791873032",
          "title": "Feather",
          "artist": "Nujabes",
          "durationMs": 175000,
          "trackNumber": 1
        },
        {
          "id": "2791873042",
          "title": "ordinary joe",
          "artist": "Nujabes",
          "durationMs": 308000,
          "trackNumber": 2
        },
        {
          "id": "2791873052",
          "title": "reflection eternal",
          "artist": "Nujabes",
          "durationMs": 260000,
          "trackNumber": 3
        },
        {
          "id": "2791873062",
          "title": "Luv (sic.) pt3",
          "artist": "Nujabes",
          "durationMs": 337000,
          "trackNumber": 4
        },
        {
          "id": "2791873072",
          "title": "Music is mine",
          "artist": "Nujabes",
          "durationMs": 260000,
          "trackNumber": 5
        },
        {
          "id": "2791873082",
          "title": "Eclipse",
          "artist": "Nujabes",
          "durationMs": 214000,
          "trackNumber": 6
        },
        {
          "id": "2791873092",
          "title": "The Sign",
          "artist": "Nujabes",
          "durationMs": 289000,
          "trackNumber": 7
        },
        {
          "id": "2791873102",
          "title": "Thank you",
          "artist": "Nujabes",
          "durationMs": 249000,
          "trackNumber": 8
        },
        {
          "id": "2791873112",
          "title": "World's end Rhapsody",
          "artist": "Nujabes",
          "durationMs": 341000,
          "trackNumber": 9
        },
        {
          "id": "2791873122",
          "title": "Modal Soul",
          "artist": "Nujabes",
          "durationMs": 281000,
          "trackNumber": 10
        },
        {
          "id": "2791873132",
          "title": "flowers",
          "artist": "Nujabes",
          "durationMs": 239000,
          "trackNumber": 11
        },
        {
          "id": "2791873142",
          "title": "sea of cloud",
          "artist": "Nujabes",
          "durationMs": 181000,
          "trackNumber": 12
        },
        {
          "id": "2791873152",
          "title": "Light on the land",
          "artist": "Nujabes",
          "durationMs": 235000,
          "trackNumber": 13
        },
        {
          "id": "2791873162",
          "title": "Horizon",
          "artist": "Nujabes",
          "durationMs": 441000,
          "trackNumber": 14
        }
      ]
    },
    "Pink Floyd :: The Dark Side of the Moon": {
      "deezerId": "12114240",
      "title": "The Dark Side of the Moon",
      "artist": "Pink Floyd",
      "artistId": "860",
      "releaseDate": "1973-03-02",
      "releaseYear": 1973,
      "nbTracks": 10,
      "cover": "https://cdn-images.dzcdn.net/images/cover/e635a8510c1a74bc089b3566ebbb9cb8/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "116914016",
          "title": "Speak to Me",
          "artist": "Pink Floyd",
          "durationMs": 64000,
          "trackNumber": 1
        },
        {
          "id": "116914018",
          "title": "Breathe (In the Air)",
          "artist": "Pink Floyd",
          "durationMs": 169000,
          "trackNumber": 2
        },
        {
          "id": "116914020",
          "title": "On the Run",
          "artist": "Pink Floyd",
          "durationMs": 216000,
          "trackNumber": 3
        },
        {
          "id": "116914022",
          "title": "Time",
          "artist": "Pink Floyd",
          "durationMs": 422000,
          "trackNumber": 4
        },
        {
          "id": "116914024",
          "title": "The Great Gig in the Sky",
          "artist": "Pink Floyd",
          "durationMs": 284000,
          "trackNumber": 5
        },
        {
          "id": "116914026",
          "title": "Money",
          "artist": "Pink Floyd",
          "durationMs": 380000,
          "trackNumber": 6
        },
        {
          "id": "116914028",
          "title": "Us and Them",
          "artist": "Pink Floyd",
          "durationMs": 472000,
          "trackNumber": 7
        },
        {
          "id": "116914030",
          "title": "Any Colour You Like",
          "artist": "Pink Floyd",
          "durationMs": 205000,
          "trackNumber": 8
        },
        {
          "id": "116914032",
          "title": "Brain Damage",
          "artist": "Pink Floyd",
          "durationMs": 230000,
          "trackNumber": 9
        },
        {
          "id": "116914034",
          "title": "Eclipse",
          "artist": "Pink Floyd",
          "durationMs": 126000,
          "trackNumber": 10
        }
      ]
    },
    "Daft Punk :: Homework": {
      "deezerId": "301775",
      "title": "Homework",
      "artist": "Daft Punk",
      "artistId": "27",
      "releaseDate": "1997-01-16",
      "releaseYear": 1997,
      "nbTracks": 16,
      "cover": "https://cdn-images.dzcdn.net/images/cover/b870579c8650cd59b1cce656dde2ef17/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "3129769",
          "title": "Daftendirekt",
          "artist": "Daft Punk",
          "durationMs": 164000,
          "trackNumber": 1
        },
        {
          "id": "3129770",
          "title": "WDPK 83.7 FM",
          "artist": "Daft Punk",
          "durationMs": 28000,
          "trackNumber": 2
        },
        {
          "id": "3129771",
          "title": "Revolution 909",
          "artist": "Daft Punk",
          "durationMs": 335000,
          "trackNumber": 3
        },
        {
          "id": "3129772",
          "title": "Da Funk",
          "artist": "Daft Punk",
          "durationMs": 328000,
          "trackNumber": 4
        },
        {
          "id": "3129773",
          "title": "Phoenix",
          "artist": "Daft Punk",
          "durationMs": 297000,
          "trackNumber": 5
        },
        {
          "id": "3129774",
          "title": "Fresh",
          "artist": "Daft Punk",
          "durationMs": 244000,
          "trackNumber": 6
        },
        {
          "id": "3129775",
          "title": "Around the World",
          "artist": "Daft Punk",
          "durationMs": 429000,
          "trackNumber": 7
        },
        {
          "id": "3129776",
          "title": "Rollin' & Scratchin'",
          "artist": "Daft Punk",
          "durationMs": 448000,
          "trackNumber": 8
        },
        {
          "id": "3129777",
          "title": "Teachers",
          "artist": "Daft Punk",
          "durationMs": 173000,
          "trackNumber": 9
        },
        {
          "id": "3129778",
          "title": "High Fidelity",
          "artist": "Daft Punk",
          "durationMs": 362000,
          "trackNumber": 10
        },
        {
          "id": "3129779",
          "title": "Rock'n Roll",
          "artist": "Daft Punk",
          "durationMs": 453000,
          "trackNumber": 11
        },
        {
          "id": "3129780",
          "title": "Oh Yeah",
          "artist": "Daft Punk",
          "durationMs": 121000,
          "trackNumber": 12
        },
        {
          "id": "3129781",
          "title": "Burnin'",
          "artist": "Daft Punk",
          "durationMs": 414000,
          "trackNumber": 13
        },
        {
          "id": "3129782",
          "title": "Indo Silver Club",
          "artist": "Daft Punk",
          "durationMs": 274000,
          "trackNumber": 14
        },
        {
          "id": "3129783",
          "title": "Alive",
          "artist": "Daft Punk",
          "durationMs": 316000,
          "trackNumber": 15
        },
        {
          "id": "3129784",
          "title": "Funk Ad",
          "artist": "Daft Punk",
          "durationMs": 51000,
          "trackNumber": 16
        }
      ]
    },
    "Daft Punk :: Alive 2007": {
      "deezerId": "304193",
      "title": "Alive 2007",
      "artist": "Daft Punk",
      "artistId": "27",
      "releaseDate": "2007-11-16",
      "releaseYear": 2007,
      "nbTracks": 13,
      "cover": "https://cdn-images.dzcdn.net/images/cover/ad3dda2e1b770ad143d5dbfeb667fa39/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "3167839",
          "title": "Robot Rock / Oh Yeah",
          "artist": "Daft Punk",
          "durationMs": 387000,
          "trackNumber": 1
        },
        {
          "id": "3167840",
          "title": "Touch It / Technologic",
          "artist": "Daft Punk",
          "durationMs": 329000,
          "trackNumber": 2
        },
        {
          "id": "3167841",
          "title": "Television Rules the Nation / Crescendolls",
          "artist": "Daft Punk",
          "durationMs": 290000,
          "trackNumber": 3
        },
        {
          "id": "3167842",
          "title": "Too Long / Steam Machine",
          "artist": "Daft Punk",
          "durationMs": 421000,
          "trackNumber": 4
        },
        {
          "id": "3167843",
          "title": "Around the World / Harder, Better, Faster, Stronger",
          "artist": "Daft Punk",
          "durationMs": 342000,
          "trackNumber": 5
        },
        {
          "id": "3167844",
          "title": "Burnin' / Too Long",
          "artist": "Daft Punk",
          "durationMs": 431000,
          "trackNumber": 6
        },
        {
          "id": "3167845",
          "title": "Face to Face / Short Circuit",
          "artist": "Daft Punk",
          "durationMs": 295000,
          "trackNumber": 7
        },
        {
          "id": "3167846",
          "title": "One More Time / Aerodynamic",
          "artist": "Daft Punk",
          "durationMs": 370000,
          "trackNumber": 8
        },
        {
          "id": "3167847",
          "title": "Aerodynamic Beats / Gabrielle , Forget About the World",
          "artist": "Daft Punk",
          "durationMs": 211000,
          "trackNumber": 9
        },
        {
          "id": "3167848",
          "title": "Prime Time of Your Life / Brainwasher / Rollin' & Scratchin' / Alive",
          "artist": "Daft Punk",
          "durationMs": 622000,
          "trackNumber": 10
        },
        {
          "id": "3167849",
          "title": "Da Funk / Daftendirekt",
          "artist": "Daft Punk",
          "durationMs": 396000,
          "trackNumber": 11
        },
        {
          "id": "3167850",
          "title": "Superheroes / Human After All / Rock'n Roll",
          "artist": "Daft Punk",
          "durationMs": 341000,
          "trackNumber": 12
        },
        {
          "id": "3167851",
          "title": "Human After All / Together / One More Time / Music Sounds Better with You",
          "artist": "Daft Punk",
          "durationMs": 598000,
          "trackNumber": 13
        }
      ]
    },
    "Daft Punk :: Human After All": {
      "deezerId": "303459",
      "title": "Human After All",
      "artist": "Daft Punk",
      "artistId": "27",
      "releaseDate": "2005-03-14",
      "releaseYear": 2005,
      "nbTracks": 10,
      "cover": "https://cdn-images.dzcdn.net/images/cover/48701ef0699add067f257045a72d06af/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "3155975",
          "title": "Human After All",
          "artist": "Daft Punk",
          "durationMs": 319000,
          "trackNumber": 1
        },
        {
          "id": "3155976",
          "title": "The Prime Time of Your Life",
          "artist": "Daft Punk",
          "durationMs": 263000,
          "trackNumber": 2
        },
        {
          "id": "3155977",
          "title": "Robot Rock",
          "artist": "Daft Punk",
          "durationMs": 287000,
          "trackNumber": 3
        },
        {
          "id": "3155978",
          "title": "Steam Machine",
          "artist": "Daft Punk",
          "durationMs": 321000,
          "trackNumber": 4
        },
        {
          "id": "3155979",
          "title": "Make Love",
          "artist": "Daft Punk",
          "durationMs": 289000,
          "trackNumber": 5
        },
        {
          "id": "3155980",
          "title": "The Brainwasher",
          "artist": "Daft Punk",
          "durationMs": 248000,
          "trackNumber": 6
        },
        {
          "id": "3155981",
          "title": "On / Off",
          "artist": "Daft Punk",
          "durationMs": 19000,
          "trackNumber": 7
        },
        {
          "id": "3155982",
          "title": "Television Rules the Nation",
          "artist": "Daft Punk",
          "durationMs": 287000,
          "trackNumber": 8
        },
        {
          "id": "3155983",
          "title": "Technologic",
          "artist": "Daft Punk",
          "durationMs": 284000,
          "trackNumber": 9
        },
        {
          "id": "3155984",
          "title": "Emotion",
          "artist": "Daft Punk",
          "durationMs": 417000,
          "trackNumber": 10
        }
      ]
    },
    "Daft Punk :: TRON: Legacy": {
      "deezerId": "321108967",
      "title": "TRON: Legacy",
      "artist": "Daft Punk",
      "artistId": "27",
      "releaseDate": "2010-12-07",
      "releaseYear": 2010,
      "nbTracks": 20,
      "cover": "https://cdn-images.dzcdn.net/images/cover/9c0250e6453c73a96d9e3a99d119ec2f/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "1762541217",
          "title": "Overture (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 148000,
          "trackNumber": 1
        },
        {
          "id": "1762541227",
          "title": "The Grid (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 97000,
          "trackNumber": 2
        },
        {
          "id": "1762541237",
          "title": "The Son of Flynn (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 95000,
          "trackNumber": 3
        },
        {
          "id": "1762541247",
          "title": "Recognizer (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 158000,
          "trackNumber": 4
        },
        {
          "id": "1762541257",
          "title": "Armory (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 123000,
          "trackNumber": 5
        },
        {
          "id": "1762541267",
          "title": "Arena (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 93000,
          "trackNumber": 6
        },
        {
          "id": "1762541277",
          "title": "Rinzler (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 138000,
          "trackNumber": 7
        },
        {
          "id": "1762541287",
          "title": "The Game Has Changed (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 205000,
          "trackNumber": 8
        },
        {
          "id": "1762541297",
          "title": "Outlands (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 162000,
          "trackNumber": 9
        },
        {
          "id": "1762541307",
          "title": "Adagio For TRON (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 251000,
          "trackNumber": 10
        },
        {
          "id": "1762541317",
          "title": "Nocturne (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 102000,
          "trackNumber": 11
        },
        {
          "id": "1762541327",
          "title": "End of Line (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 156000,
          "trackNumber": 12
        },
        {
          "id": "1762541337",
          "title": "Derezzed (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 104000,
          "trackNumber": 13
        },
        {
          "id": "1762541347",
          "title": "Fall (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 83000,
          "trackNumber": 14
        },
        {
          "id": "1762541357",
          "title": "Solar Sailer (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 162000,
          "trackNumber": 15
        },
        {
          "id": "1762541367",
          "title": "Rectifier (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 134000,
          "trackNumber": 16
        },
        {
          "id": "1762541377",
          "title": "Disc Wars (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 251000,
          "trackNumber": 17
        },
        {
          "id": "1762541387",
          "title": "C.L.U. (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 279000,
          "trackNumber": 18
        },
        {
          "id": "1762541397",
          "title": "Arrival (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 120000,
          "trackNumber": 19
        },
        {
          "id": "1762541407",
          "title": "Flynn Lives (From \"TRON: Legacy\"/Score)",
          "artist": "Daft Punk",
          "durationMs": 202000,
          "trackNumber": 20
        }
      ]
    },
    "Radiohead :: Kid A": {
      "deezerId": "14880741",
      "title": "Kid A",
      "artist": "Radiohead",
      "artistId": "399",
      "releaseDate": "2000-10-02",
      "releaseYear": 2000,
      "nbTracks": 11,
      "cover": "https://cdn-images.dzcdn.net/images/cover/e5925065cdb1cefbc3bd75af4a1f1801/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "138547587",
          "title": "Everything In Its Right Place",
          "artist": "Radiohead",
          "durationMs": 251000,
          "trackNumber": 1
        },
        {
          "id": "138547589",
          "title": "Kid A",
          "artist": "Radiohead",
          "durationMs": 284000,
          "trackNumber": 2
        },
        {
          "id": "138547591",
          "title": "The National Anthem",
          "artist": "Radiohead",
          "durationMs": 351000,
          "trackNumber": 3
        },
        {
          "id": "138547593",
          "title": "How to Disappear Completely",
          "artist": "Radiohead",
          "durationMs": 356000,
          "trackNumber": 4
        },
        {
          "id": "138547595",
          "title": "Treefingers",
          "artist": "Radiohead",
          "durationMs": 222000,
          "trackNumber": 5
        },
        {
          "id": "138547597",
          "title": "Optimistic",
          "artist": "Radiohead",
          "durationMs": 315000,
          "trackNumber": 6
        },
        {
          "id": "138547599",
          "title": "In Limbo",
          "artist": "Radiohead",
          "durationMs": 211000,
          "trackNumber": 7
        },
        {
          "id": "138547601",
          "title": "Idioteque",
          "artist": "Radiohead",
          "durationMs": 309000,
          "trackNumber": 8
        },
        {
          "id": "138547603",
          "title": "Morning Bell",
          "artist": "Radiohead",
          "durationMs": 275000,
          "trackNumber": 9
        },
        {
          "id": "138547605",
          "title": "Motion Picture Soundtrack",
          "artist": "Radiohead",
          "durationMs": 200000,
          "trackNumber": 10
        },
        {
          "id": "138547607",
          "title": "Untitled",
          "artist": "Radiohead",
          "durationMs": 52000,
          "trackNumber": 11
        }
      ]
    },
    "Radiohead :: The Bends": {
      "deezerId": "14880317",
      "title": "The Bends",
      "artist": "Radiohead",
      "artistId": "399",
      "releaseDate": "1994-11-01",
      "releaseYear": 1994,
      "nbTracks": 12,
      "cover": "https://cdn-images.dzcdn.net/images/cover/0d2ccaf5f7b35af57f3d9c8f4504a6e6/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "138544257",
          "title": "Planet Telex",
          "artist": "Radiohead",
          "durationMs": 259000,
          "trackNumber": 1
        },
        {
          "id": "138544259",
          "title": "The Bends",
          "artist": "Radiohead",
          "durationMs": 246000,
          "trackNumber": 2
        },
        {
          "id": "138544261",
          "title": "High and Dry",
          "artist": "Radiohead",
          "durationMs": 257000,
          "trackNumber": 3
        },
        {
          "id": "138544263",
          "title": "Fake Plastic Trees",
          "artist": "Radiohead",
          "durationMs": 290000,
          "trackNumber": 4
        },
        {
          "id": "138544265",
          "title": "Bones",
          "artist": "Radiohead",
          "durationMs": 189000,
          "trackNumber": 5
        },
        {
          "id": "138544267",
          "title": "(Nice Dream)",
          "artist": "Radiohead",
          "durationMs": 233000,
          "trackNumber": 6
        },
        {
          "id": "138544269",
          "title": "Just",
          "artist": "Radiohead",
          "durationMs": 234000,
          "trackNumber": 7
        },
        {
          "id": "138544271",
          "title": "My Iron Lung",
          "artist": "Radiohead",
          "durationMs": 276000,
          "trackNumber": 8
        },
        {
          "id": "138544273",
          "title": "Bullet Proof ... I Wish I Was",
          "artist": "Radiohead",
          "durationMs": 208000,
          "trackNumber": 9
        },
        {
          "id": "138544275",
          "title": "Black Star",
          "artist": "Radiohead",
          "durationMs": 247000,
          "trackNumber": 10
        },
        {
          "id": "138544277",
          "title": "Sulk",
          "artist": "Radiohead",
          "durationMs": 222000,
          "trackNumber": 11
        },
        {
          "id": "138544279",
          "title": "Street Spirit (Fade Out)",
          "artist": "Radiohead",
          "durationMs": 253000,
          "trackNumber": 12
        }
      ]
    },
    "Radiohead :: A Moon Shaped Pool": {
      "deezerId": "14879823",
      "title": "A Moon Shaped Pool",
      "artist": "Radiohead",
      "artistId": "399",
      "releaseDate": "2016-05-09",
      "releaseYear": 2016,
      "nbTracks": 11,
      "cover": "https://cdn-images.dzcdn.net/images/cover/e9232e4391ed1206cc0bd6ab17822177/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "138540791",
          "title": "Burn the Witch",
          "artist": "Radiohead",
          "durationMs": 220000,
          "trackNumber": 1
        },
        {
          "id": "138540793",
          "title": "Daydreaming",
          "artist": "Radiohead",
          "durationMs": 384000,
          "trackNumber": 2
        },
        {
          "id": "138540795",
          "title": "Decks Dark",
          "artist": "Radiohead",
          "durationMs": 281000,
          "trackNumber": 3
        },
        {
          "id": "138540797",
          "title": "Desert Island Disk",
          "artist": "Radiohead",
          "durationMs": 224000,
          "trackNumber": 4
        },
        {
          "id": "138540799",
          "title": "Ful Stop",
          "artist": "Radiohead",
          "durationMs": 367000,
          "trackNumber": 5
        },
        {
          "id": "138540801",
          "title": "Glass Eyes",
          "artist": "Radiohead",
          "durationMs": 172000,
          "trackNumber": 6
        },
        {
          "id": "138540803",
          "title": "Identikit",
          "artist": "Radiohead",
          "durationMs": 266000,
          "trackNumber": 7
        },
        {
          "id": "138540805",
          "title": "The Numbers",
          "artist": "Radiohead",
          "durationMs": 345000,
          "trackNumber": 8
        },
        {
          "id": "138540807",
          "title": "Present Tense",
          "artist": "Radiohead",
          "durationMs": 306000,
          "trackNumber": 9
        },
        {
          "id": "138540809",
          "title": "Tinker Tailor Soldier Sailor Rich Man Poor Man Beggar Man Thief",
          "artist": "Radiohead",
          "durationMs": 303000,
          "trackNumber": 10
        },
        {
          "id": "138540811",
          "title": "True Love Waits",
          "artist": "Radiohead",
          "durationMs": 283000,
          "trackNumber": 11
        }
      ]
    },
    "Radiohead :: Hail to the Thief": {
      "deezerId": "14879739",
      "title": "Hail to the Thief",
      "artist": "Radiohead",
      "artistId": "399",
      "releaseDate": "2003-06-09",
      "releaseYear": 2003,
      "nbTracks": 14,
      "cover": "https://cdn-images.dzcdn.net/images/cover/d3d9e1f53d60c5d2c764b20870aab69e/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "138540275",
          "title": "2 + 2 = 5",
          "artist": "Radiohead",
          "durationMs": 199000,
          "trackNumber": 1
        },
        {
          "id": "138540277",
          "title": "Sit Down. Stand Up",
          "artist": "Radiohead",
          "durationMs": 259000,
          "trackNumber": 2
        },
        {
          "id": "138540279",
          "title": "Sail To The Moon",
          "artist": "Radiohead",
          "durationMs": 258000,
          "trackNumber": 3
        },
        {
          "id": "138540281",
          "title": "Backdrifts",
          "artist": "Radiohead",
          "durationMs": 322000,
          "trackNumber": 4
        },
        {
          "id": "138540283",
          "title": "Go To Sleep",
          "artist": "Radiohead",
          "durationMs": 201000,
          "trackNumber": 5
        },
        {
          "id": "138540285",
          "title": "Where I End and You Begin",
          "artist": "Radiohead",
          "durationMs": 269000,
          "trackNumber": 6
        },
        {
          "id": "138540287",
          "title": "We Suck Young Blood",
          "artist": "Radiohead",
          "durationMs": 296000,
          "trackNumber": 7
        },
        {
          "id": "138540289",
          "title": "The Gloaming",
          "artist": "Radiohead",
          "durationMs": 212000,
          "trackNumber": 8
        },
        {
          "id": "138540291",
          "title": "There, There",
          "artist": "Radiohead",
          "durationMs": 323000,
          "trackNumber": 9
        },
        {
          "id": "138540293",
          "title": "I Will",
          "artist": "Radiohead",
          "durationMs": 119000,
          "trackNumber": 10
        },
        {
          "id": "138540295",
          "title": "A Punch Up at a Wedding",
          "artist": "Radiohead",
          "durationMs": 297000,
          "trackNumber": 11
        },
        {
          "id": "138540297",
          "title": "Myxomatosis",
          "artist": "Radiohead",
          "durationMs": 232000,
          "trackNumber": 12
        },
        {
          "id": "138540299",
          "title": "Scatterbrain",
          "artist": "Radiohead",
          "durationMs": 201000,
          "trackNumber": 13
        },
        {
          "id": "138540301",
          "title": "A Wolf At the Door",
          "artist": "Radiohead",
          "durationMs": 201000,
          "trackNumber": 14
        }
      ]
    },
    "Tame Impala :: Lonerism": {
      "deezerId": "5946143",
      "title": "Lonerism",
      "artist": "Tame Impala",
      "artistId": "134790",
      "releaseDate": "2012-10-09",
      "releaseYear": 2012,
      "nbTracks": 12,
      "cover": "https://cdn-images.dzcdn.net/images/cover/9fe30ce99ef17cb1250bef071f15ccee/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "60765501",
          "title": "Be Above It",
          "artist": "Tame Impala",
          "durationMs": 202000,
          "trackNumber": 1
        },
        {
          "id": "60765502",
          "title": "Endors Toi",
          "artist": "Tame Impala",
          "durationMs": 187000,
          "trackNumber": 2
        },
        {
          "id": "60765503",
          "title": "Apocalypse Dreams",
          "artist": "Tame Impala",
          "durationMs": 357000,
          "trackNumber": 3
        },
        {
          "id": "60765504",
          "title": "Mind Mischief",
          "artist": "Tame Impala",
          "durationMs": 272000,
          "trackNumber": 4
        },
        {
          "id": "60765505",
          "title": "Music To Walk Home By",
          "artist": "Tame Impala",
          "durationMs": 312000,
          "trackNumber": 5
        },
        {
          "id": "60765506",
          "title": "Why Won't They Talk To Me?",
          "artist": "Tame Impala",
          "durationMs": 286000,
          "trackNumber": 6
        },
        {
          "id": "60765507",
          "title": "Feels Like We Only Go Backwards",
          "artist": "Tame Impala",
          "durationMs": 193000,
          "trackNumber": 7
        },
        {
          "id": "60765508",
          "title": "Keep On Lying",
          "artist": "Tame Impala",
          "durationMs": 355000,
          "trackNumber": 8
        },
        {
          "id": "60765509",
          "title": "Elephant",
          "artist": "Tame Impala",
          "durationMs": 213000,
          "trackNumber": 9
        },
        {
          "id": "60765510",
          "title": "She Just Won't Believe Me",
          "artist": "Tame Impala",
          "durationMs": 57000,
          "trackNumber": 10
        },
        {
          "id": "60765511",
          "title": "Nothing That Has Happened So Far Has Been Anything We Could Control",
          "artist": "Tame Impala",
          "durationMs": 361000,
          "trackNumber": 11
        },
        {
          "id": "60765512",
          "title": "Sun's Coming Up",
          "artist": "Tame Impala",
          "durationMs": 320000,
          "trackNumber": 12
        }
      ]
    },
    "Tame Impala :: The Slow Rush": {
      "deezerId": "130876272",
      "title": "The Slow Rush",
      "artist": "Tame Impala",
      "artistId": "134790",
      "releaseDate": "2020-02-14",
      "releaseYear": 2020,
      "nbTracks": 12,
      "cover": "https://cdn-images.dzcdn.net/images/cover/d8eb61bd4becf79a602a75b69eebde7d/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "872345262",
          "title": "One More Year",
          "artist": "Tame Impala",
          "durationMs": 322000,
          "trackNumber": 1
        },
        {
          "id": "872345272",
          "title": "Instant Destiny",
          "artist": "Tame Impala",
          "durationMs": 194000,
          "trackNumber": 2
        },
        {
          "id": "872345282",
          "title": "Borderline",
          "artist": "Tame Impala",
          "durationMs": 238000,
          "trackNumber": 3
        },
        {
          "id": "872345292",
          "title": "Posthumous Forgiveness",
          "artist": "Tame Impala",
          "durationMs": 366000,
          "trackNumber": 4
        },
        {
          "id": "872345302",
          "title": "Breathe Deeper",
          "artist": "Tame Impala",
          "durationMs": 373000,
          "trackNumber": 5
        },
        {
          "id": "872345312",
          "title": "Tomorrow's Dust",
          "artist": "Tame Impala",
          "durationMs": 327000,
          "trackNumber": 6
        },
        {
          "id": "872345322",
          "title": "On Track",
          "artist": "Tame Impala",
          "durationMs": 302000,
          "trackNumber": 7
        },
        {
          "id": "872345332",
          "title": "Lost In Yesterday",
          "artist": "Tame Impala",
          "durationMs": 250000,
          "trackNumber": 8
        },
        {
          "id": "872345342",
          "title": "Is It True",
          "artist": "Tame Impala",
          "durationMs": 238000,
          "trackNumber": 9
        },
        {
          "id": "872345352",
          "title": "It Might Be Time",
          "artist": "Tame Impala",
          "durationMs": 273000,
          "trackNumber": 10
        },
        {
          "id": "872345362",
          "title": "Glimmer",
          "artist": "Tame Impala",
          "durationMs": 129000,
          "trackNumber": 11
        },
        {
          "id": "872345372",
          "title": "One More Hour",
          "artist": "Tame Impala",
          "durationMs": 433000,
          "trackNumber": 12
        }
      ]
    },
    "Kendrick Lamar :: DAMN.": {
      "deezerId": "39949511",
      "title": "DAMN.",
      "artist": "Kendrick Lamar",
      "artistId": "525046",
      "releaseDate": "2017-04-14",
      "releaseYear": 2017,
      "nbTracks": 14,
      "cover": "https://cdn-images.dzcdn.net/images/cover/7ce6b8452fae425557067db6e6a1cad5/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "350171241",
          "title": "BLOOD.",
          "artist": "Kendrick Lamar",
          "durationMs": 118000,
          "trackNumber": 1
        },
        {
          "id": "350171251",
          "title": "DNA.",
          "artist": "Kendrick Lamar",
          "durationMs": 185000,
          "trackNumber": 2
        },
        {
          "id": "350171261",
          "title": "YAH.",
          "artist": "Kendrick Lamar",
          "durationMs": 160000,
          "trackNumber": 3
        },
        {
          "id": "350171271",
          "title": "ELEMENT.",
          "artist": "Kendrick Lamar",
          "durationMs": 208000,
          "trackNumber": 4
        },
        {
          "id": "350171281",
          "title": "FEEL.",
          "artist": "Kendrick Lamar",
          "durationMs": 214000,
          "trackNumber": 5
        },
        {
          "id": "350171291",
          "title": "LOYALTY.",
          "artist": "Kendrick Lamar",
          "durationMs": 227000,
          "trackNumber": 6
        },
        {
          "id": "350171301",
          "title": "PRIDE.",
          "artist": "Kendrick Lamar",
          "durationMs": 275000,
          "trackNumber": 7
        },
        {
          "id": "350171311",
          "title": "HUMBLE.",
          "artist": "Kendrick Lamar",
          "durationMs": 177000,
          "trackNumber": 8
        },
        {
          "id": "350171321",
          "title": "LUST.",
          "artist": "Kendrick Lamar",
          "durationMs": 307000,
          "trackNumber": 9
        },
        {
          "id": "350171331",
          "title": "LOVE.",
          "artist": "Kendrick Lamar",
          "durationMs": 213000,
          "trackNumber": 10
        },
        {
          "id": "350171341",
          "title": "XXX.",
          "artist": "Kendrick Lamar",
          "durationMs": 254000,
          "trackNumber": 11
        },
        {
          "id": "350171351",
          "title": "FEAR.",
          "artist": "Kendrick Lamar",
          "durationMs": 460000,
          "trackNumber": 12
        },
        {
          "id": "350171361",
          "title": "GOD.",
          "artist": "Kendrick Lamar",
          "durationMs": 248000,
          "trackNumber": 13
        },
        {
          "id": "350171371",
          "title": "DUCKWORTH.",
          "artist": "Kendrick Lamar",
          "durationMs": 248000,
          "trackNumber": 14
        }
      ]
    },
    "Kendrick Lamar :: GNX": {
      "deezerId": "674017741",
      "title": "GNX",
      "artist": "Kendrick Lamar",
      "artistId": "525046",
      "releaseDate": "2024-11-22",
      "releaseYear": 2024,
      "nbTracks": 12,
      "cover": "https://cdn-images.dzcdn.net/images/cover/da5256ff8cacfe9ad90521f6e3792259/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "3106817641",
          "title": "wacced out murals",
          "artist": "Kendrick Lamar",
          "durationMs": 317000,
          "trackNumber": 1
        },
        {
          "id": "3106817651",
          "title": "squabble up",
          "artist": "Kendrick Lamar",
          "durationMs": 158000,
          "trackNumber": 2
        },
        {
          "id": "3106817661",
          "title": "luther",
          "artist": "Kendrick Lamar",
          "durationMs": 178000,
          "trackNumber": 3
        },
        {
          "id": "3106817671",
          "title": "man at the garden",
          "artist": "Kendrick Lamar",
          "durationMs": 233000,
          "trackNumber": 4
        },
        {
          "id": "3106817681",
          "title": "hey now",
          "artist": "Kendrick Lamar",
          "durationMs": 217000,
          "trackNumber": 5
        },
        {
          "id": "3106817691",
          "title": "reincarnated",
          "artist": "Kendrick Lamar",
          "durationMs": 276000,
          "trackNumber": 6
        },
        {
          "id": "3106817701",
          "title": "tv off",
          "artist": "Kendrick Lamar",
          "durationMs": 221000,
          "trackNumber": 7
        },
        {
          "id": "3106817711",
          "title": "dodger blue",
          "artist": "Kendrick Lamar",
          "durationMs": 131000,
          "trackNumber": 8
        },
        {
          "id": "3106817721",
          "title": "peekaboo",
          "artist": "Kendrick Lamar",
          "durationMs": 156000,
          "trackNumber": 9
        },
        {
          "id": "3106817731",
          "title": "heart pt. 6",
          "artist": "Kendrick Lamar",
          "durationMs": 292000,
          "trackNumber": 10
        },
        {
          "id": "3106817741",
          "title": "gnx",
          "artist": "Kendrick Lamar",
          "durationMs": 194000,
          "trackNumber": 11
        },
        {
          "id": "3106817751",
          "title": "gloria",
          "artist": "Kendrick Lamar",
          "durationMs": 288000,
          "trackNumber": 12
        }
      ]
    },
    "Gorillaz :: Plastic Beach": {
      "deezerId": "502723",
      "title": "Plastic Beach",
      "artist": "Gorillaz",
      "artistId": "14",
      "releaseDate": "2010-03-03",
      "releaseYear": 2010,
      "nbTracks": 16,
      "cover": "https://cdn-images.dzcdn.net/images/cover/4ddf15e6d4fa3cf61fdc8271cdec4815/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "5490690",
          "title": "Orchestral Intro (feat. Sinfonia ViVA)",
          "artist": "Gorillaz",
          "durationMs": 69000,
          "trackNumber": 1
        },
        {
          "id": "5490691",
          "title": "Welcome to the World of the Plastic Beach (feat. Snoop Dogg and Hypnotic Brass Ensemble)",
          "artist": "Gorillaz",
          "durationMs": 215000,
          "trackNumber": 2
        },
        {
          "id": "5490692",
          "title": "White Flag (feat. Bashy, Kano and the National Orchestra for Arabic Music)",
          "artist": "Gorillaz",
          "durationMs": 223000,
          "trackNumber": 3
        },
        {
          "id": "5490693",
          "title": "Rhinestone Eyes",
          "artist": "Gorillaz",
          "durationMs": 200000,
          "trackNumber": 4
        },
        {
          "id": "5490694",
          "title": "Stylo (feat. Mos Def and Bobby Womack)",
          "artist": "Gorillaz",
          "durationMs": 270000,
          "trackNumber": 5
        },
        {
          "id": "5490695",
          "title": "Superfast Jellyfish (feat. Gruff Rhys and De La Soul)",
          "artist": "Gorillaz",
          "durationMs": 174000,
          "trackNumber": 6
        },
        {
          "id": "5490696",
          "title": "Empire Ants (feat. Little Dragon)",
          "artist": "Gorillaz",
          "durationMs": 283000,
          "trackNumber": 7
        },
        {
          "id": "5490697",
          "title": "Glitter Freeze (feat. Mark E Smith)",
          "artist": "Gorillaz",
          "durationMs": 243000,
          "trackNumber": 8
        },
        {
          "id": "5490698",
          "title": "Some Kind of Nature (feat. Lou Reed)",
          "artist": "Gorillaz",
          "durationMs": 179000,
          "trackNumber": 9
        },
        {
          "id": "5490699",
          "title": "On Melancholy Hill",
          "artist": "Gorillaz",
          "durationMs": 233000,
          "trackNumber": 10
        },
        {
          "id": "5490700",
          "title": "Broken",
          "artist": "Gorillaz",
          "durationMs": 197000,
          "trackNumber": 11
        },
        {
          "id": "5490701",
          "title": "Sweepstakes (feat. Mos Def and Hypnotic Brass Ensemble)",
          "artist": "Gorillaz",
          "durationMs": 320000,
          "trackNumber": 12
        },
        {
          "id": "5490702",
          "title": "Plastic Beach (feat. Mick Jones and Paul Simonon)",
          "artist": "Gorillaz",
          "durationMs": 227000,
          "trackNumber": 13
        },
        {
          "id": "5490703",
          "title": "To Binge (feat. Little Dragon)",
          "artist": "Gorillaz",
          "durationMs": 235000,
          "trackNumber": 14
        },
        {
          "id": "5490704",
          "title": "Cloud of Unknowing (feat. Bobby Womack and Sinfonia ViVA)",
          "artist": "Gorillaz",
          "durationMs": 186000,
          "trackNumber": 15
        },
        {
          "id": "5490705",
          "title": "Pirate Jet",
          "artist": "Gorillaz",
          "durationMs": 152000,
          "trackNumber": 16
        }
      ]
    },
    "Frank Ocean :: channel ORANGE": {
      "deezerId": "9908666",
      "title": "channel ORANGE",
      "artist": "Frank Ocean",
      "artistId": "1350335",
      "releaseDate": "2012-01-01",
      "releaseYear": 2012,
      "nbTracks": 17,
      "cover": "https://cdn-images.dzcdn.net/images/cover/519400e29d268f449cf00af879e71af6/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "97328560",
          "title": "Start",
          "artist": "Frank Ocean",
          "durationMs": 46000,
          "trackNumber": 1
        },
        {
          "id": "97328562",
          "title": "Thinkin Bout You",
          "artist": "Frank Ocean",
          "durationMs": 202000,
          "trackNumber": 2
        },
        {
          "id": "97328564",
          "title": "Fertilizer",
          "artist": "Frank Ocean",
          "durationMs": 40000,
          "trackNumber": 3
        },
        {
          "id": "97328566",
          "title": "Sierra Leone",
          "artist": "Frank Ocean",
          "durationMs": 149000,
          "trackNumber": 4
        },
        {
          "id": "97328568",
          "title": "Sweet Life",
          "artist": "Frank Ocean",
          "durationMs": 263000,
          "trackNumber": 5
        },
        {
          "id": "97328570",
          "title": "Not Just Money",
          "artist": "Frank Ocean",
          "durationMs": 60000,
          "trackNumber": 6
        },
        {
          "id": "97328572",
          "title": "Super Rich Kids",
          "artist": "Frank Ocean",
          "durationMs": 305000,
          "trackNumber": 7
        },
        {
          "id": "97328574",
          "title": "Pilot Jones",
          "artist": "Frank Ocean",
          "durationMs": 184000,
          "trackNumber": 8
        },
        {
          "id": "97328576",
          "title": "Crack Rock",
          "artist": "Frank Ocean",
          "durationMs": 224000,
          "trackNumber": 9
        },
        {
          "id": "97328578",
          "title": "Pyramids",
          "artist": "Frank Ocean",
          "durationMs": 593000,
          "trackNumber": 10
        },
        {
          "id": "97328580",
          "title": "Lost",
          "artist": "Frank Ocean",
          "durationMs": 234000,
          "trackNumber": 11
        },
        {
          "id": "97328582",
          "title": "White",
          "artist": "Frank Ocean",
          "durationMs": 76000,
          "trackNumber": 12
        },
        {
          "id": "97328584",
          "title": "Monks",
          "artist": "Frank Ocean",
          "durationMs": 200000,
          "trackNumber": 13
        },
        {
          "id": "97328586",
          "title": "Bad Religion",
          "artist": "Frank Ocean",
          "durationMs": 175000,
          "trackNumber": 14
        },
        {
          "id": "97328588",
          "title": "Pink Matter",
          "artist": "Frank Ocean",
          "durationMs": 269000,
          "trackNumber": 15
        },
        {
          "id": "97328590",
          "title": "Forrest Gump",
          "artist": "Frank Ocean",
          "durationMs": 195000,
          "trackNumber": 16
        },
        {
          "id": "97328592",
          "title": "End",
          "artist": "Frank Ocean",
          "durationMs": 134000,
          "trackNumber": 17
        }
      ]
    },
    "Fleetwood Mac :: Tusk": {
      "deezerId": "11753484",
      "title": "Tusk",
      "artist": "Fleetwood Mac",
      "artistId": "169",
      "releaseDate": "1979-10-12",
      "releaseYear": 1979,
      "nbTracks": 20,
      "cover": "https://cdn-images.dzcdn.net/images/cover/195730d781bb0bb9b723bdfe30ed1977/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "113469688",
          "title": "Over & Over (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 274000,
          "trackNumber": 1
        },
        {
          "id": "113469690",
          "title": "The Ledge (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 127000,
          "trackNumber": 2
        },
        {
          "id": "113469692",
          "title": "Think About Me (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 164000,
          "trackNumber": 3
        },
        {
          "id": "113469694",
          "title": "Save Me a Place (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 162000,
          "trackNumber": 4
        },
        {
          "id": "113469696",
          "title": "Sara (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 390000,
          "trackNumber": 5
        },
        {
          "id": "113469698",
          "title": "What Makes You Think You're the One (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 210000,
          "trackNumber": 6
        },
        {
          "id": "113469700",
          "title": "Storms (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 330000,
          "trackNumber": 7
        },
        {
          "id": "113469702",
          "title": "That's All for Everyone (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 181000,
          "trackNumber": 8
        },
        {
          "id": "113469704",
          "title": "Not That Funny (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 194000,
          "trackNumber": 9
        },
        {
          "id": "113469706",
          "title": "Sisters of the Moon (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 283000,
          "trackNumber": 10
        },
        {
          "id": "113469708",
          "title": "Angel (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 294000,
          "trackNumber": 11
        },
        {
          "id": "113469710",
          "title": "That's Enough for Me (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 110000,
          "trackNumber": 12
        },
        {
          "id": "113469712",
          "title": "Brown Eyes (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 267000,
          "trackNumber": 13
        },
        {
          "id": "113469714",
          "title": "Never Make Me Cry (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 138000,
          "trackNumber": 14
        },
        {
          "id": "113469716",
          "title": "I Know I'm Not Wrong (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 181000,
          "trackNumber": 15
        },
        {
          "id": "113469718",
          "title": "Honey Hi (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 165000,
          "trackNumber": 16
        },
        {
          "id": "113469720",
          "title": "Beautiful Child (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 321000,
          "trackNumber": 17
        },
        {
          "id": "113469722",
          "title": "Walk a Thin Line (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 224000,
          "trackNumber": 18
        },
        {
          "id": "113469724",
          "title": "Tusk (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 217000,
          "trackNumber": 19
        },
        {
          "id": "113469726",
          "title": "Never Forget (2015 Remaster)",
          "artist": "Fleetwood Mac",
          "durationMs": 218000,
          "trackNumber": 20
        }
      ]
    },
    "Pink Floyd :: Wish You Were Here": {
      "deezerId": "12114242",
      "title": "Wish You Were Here",
      "artist": "Pink Floyd",
      "artistId": "860",
      "releaseDate": "1975-09-12",
      "releaseYear": 1975,
      "nbTracks": 5,
      "cover": "https://cdn-images.dzcdn.net/images/cover/cb029c785b8d0cd624ddee9d4127ceff/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "116914036",
          "title": "Shine On You Crazy Diamond (Pts. 1-5)",
          "artist": "Pink Floyd",
          "durationMs": 812000,
          "trackNumber": 1
        },
        {
          "id": "116914038",
          "title": "Welcome to the Machine",
          "artist": "Pink Floyd",
          "durationMs": 451000,
          "trackNumber": 2
        },
        {
          "id": "116914040",
          "title": "Have a Cigar",
          "artist": "Pink Floyd",
          "durationMs": 307000,
          "trackNumber": 3
        },
        {
          "id": "116914042",
          "title": "Wish You Were Here",
          "artist": "Pink Floyd",
          "durationMs": 334000,
          "trackNumber": 4
        },
        {
          "id": "116914044",
          "title": "Shine On You Crazy Diamond (Pts. 6-9)",
          "artist": "Pink Floyd",
          "durationMs": 749000,
          "trackNumber": 5
        }
      ]
    },
    "Pink Floyd :: Animals": {
      "deezerId": "12114246",
      "title": "Animals",
      "artist": "Pink Floyd",
      "artistId": "860",
      "releaseDate": "1977-01-23",
      "releaseYear": 1977,
      "nbTracks": 5,
      "cover": "https://cdn-images.dzcdn.net/images/cover/ede2e11516199af680b415cd42d42c28/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "116914076",
          "title": "Pigs on the Wing 1",
          "artist": "Pink Floyd",
          "durationMs": 84000,
          "trackNumber": 1
        },
        {
          "id": "116914078",
          "title": "Dogs",
          "artist": "Pink Floyd",
          "durationMs": 1025000,
          "trackNumber": 2
        },
        {
          "id": "116914080",
          "title": "Pigs (Three Different Ones)",
          "artist": "Pink Floyd",
          "durationMs": 685000,
          "trackNumber": 3
        },
        {
          "id": "116914082",
          "title": "Sheep",
          "artist": "Pink Floyd",
          "durationMs": 619000,
          "trackNumber": 4
        },
        {
          "id": "116914084",
          "title": "Pigs on the Wing 2",
          "artist": "Pink Floyd",
          "durationMs": 86000,
          "trackNumber": 5
        }
      ]
    },
    "Sade :: Diamond Life": {
      "deezerId": "162457162",
      "title": "Diamond Life",
      "artist": "Sade",
      "artistId": "202",
      "releaseDate": "1984-07-16",
      "releaseYear": 1984,
      "nbTracks": 9,
      "cover": "https://cdn-images.dzcdn.net/images/cover/45443734d0de7e2f8ee2933992a14899/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "1030591232",
          "title": "Smooth Operator",
          "artist": "Sade",
          "durationMs": 297000,
          "trackNumber": 1
        },
        {
          "id": "1030591242",
          "title": "Your Love Is King",
          "artist": "Sade",
          "durationMs": 219000,
          "trackNumber": 2
        },
        {
          "id": "1030591252",
          "title": "Hang On to Your Love (Long Version)",
          "artist": "Sade",
          "durationMs": 353000,
          "trackNumber": 3
        },
        {
          "id": "1030591262",
          "title": "Frankie's First Affair",
          "artist": "Sade",
          "durationMs": 278000,
          "trackNumber": 4
        },
        {
          "id": "1030591272",
          "title": "When Am I Going to Make a Living",
          "artist": "Sade",
          "durationMs": 205000,
          "trackNumber": 5
        },
        {
          "id": "1030591282",
          "title": "Cherry Pie",
          "artist": "Sade",
          "durationMs": 380000,
          "trackNumber": 6
        },
        {
          "id": "1030591292",
          "title": "Sally",
          "artist": "Sade",
          "durationMs": 320000,
          "trackNumber": 7
        },
        {
          "id": "1030591302",
          "title": "I Will Be Your Friend",
          "artist": "Sade",
          "durationMs": 283000,
          "trackNumber": 8
        },
        {
          "id": "1030591312",
          "title": "Why Can't We Live Together",
          "artist": "Sade",
          "durationMs": 327000,
          "trackNumber": 9
        }
      ]
    },
    "Miles Davis :: Bitches Brew": {
      "deezerId": "645702",
      "title": "Bitches Brew",
      "artist": "Miles Davis",
      "artistId": "1910",
      "releaseDate": "1970-03-30",
      "releaseYear": 1970,
      "nbTracks": 7,
      "cover": "https://cdn-images.dzcdn.net/images/cover/bbc96da10e597caa2cb32e98f9af037a/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "7011525",
          "title": "Pharaoh's Dance",
          "artist": "Miles Davis",
          "durationMs": 1205000,
          "trackNumber": 1
        },
        {
          "id": "7011523",
          "title": "Bitches Brew (feat. Wayne Shorter, Bennie Maupin, John McLaughlin, Chick Corea, Joe Zawinul, Dave Holland & Harvey Brooks)",
          "artist": "Miles Davis",
          "durationMs": 1618000,
          "trackNumber": 2
        },
        {
          "id": "7011524",
          "title": "Spanish Key (feat. Wayne Shorter, Bennie Maupin, John McLaughlin, Chick Corea, Joe Zawinul, Dave Holland & Harvey Brooks)",
          "artist": "Miles Davis",
          "durationMs": 1052000,
          "trackNumber": 3
        },
        {
          "id": "7011526",
          "title": "John McLaughlin (feat. Wayne Shorter, Bennie Maupin, John McLaughlin, Chick Corea, Joe Zawinul, Dave Holland & Harvey Brooks)",
          "artist": "Miles Davis",
          "durationMs": 262000,
          "trackNumber": 4
        },
        {
          "id": "7011529",
          "title": "Miles Runs the Voodoo Down (feat. Wayne Shorter, Bennie Maupin, John McLaughlin, Chick Corea, Joe Zawinul, Dave Holland & Harvey B",
          "artist": "Miles Davis",
          "durationMs": 842000,
          "trackNumber": 5
        },
        {
          "id": "7011528",
          "title": "Sanctuary (feat. Wayne Shorter, Bennie Maupin, John McLaughlin, Chick Corea, Joe Zawinul, Dave Holland & Harvey Brooks)",
          "artist": "Miles Davis",
          "durationMs": 657000,
          "trackNumber": 6
        },
        {
          "id": "7011527",
          "title": "Feio (feat. Wayne Shorter, John McLaughlin, Chick Corea, Joe Zawinul & Dave Holland)",
          "artist": "Miles Davis",
          "durationMs": 709000,
          "trackNumber": 7
        }
      ]
    },
    "Nujabes :: Metaphorical Music": {
      "deezerId": "584380142",
      "title": "Metaphorical Music",
      "artist": "Nujabes",
      "artistId": "1978",
      "releaseDate": "2003-08-21",
      "releaseYear": 2003,
      "nbTracks": 15,
      "cover": "https://cdn-images.dzcdn.net/images/cover/1101dad700ff330a9ca2c6915135af4e/1000x1000-000000-80-0-0.jpg",
      "tracks": [
        {
          "id": "2791872342",
          "title": "Blessing It -remix",
          "artist": "Nujabes",
          "durationMs": 203000,
          "trackNumber": 1
        },
        {
          "id": "2791872352",
          "title": "Horn in the middle",
          "artist": "Nujabes",
          "durationMs": 248000,
          "trackNumber": 2
        },
        {
          "id": "2791872362",
          "title": "Lady Brown",
          "artist": "Nujabes",
          "durationMs": 199000,
          "trackNumber": 3
        },
        {
          "id": "2791872372",
          "title": "Kumomi",
          "artist": "Nujabes",
          "durationMs": 233000,
          "trackNumber": 4
        },
        {
          "id": "2791872382",
          "title": "Highs 2 Lows",
          "artist": "Nujabes",
          "durationMs": 277000,
          "trackNumber": 5
        },
        {
          "id": "2791872392",
          "title": "Beat laments the world",
          "artist": "Nujabes",
          "durationMs": 263000,
          "trackNumber": 6
        },
        {
          "id": "2791872402",
          "title": "Letter from Yokosuka",
          "artist": "Nujabes",
          "durationMs": 189000,
          "trackNumber": 7
        },
        {
          "id": "2791872412",
          "title": "Think Different",
          "artist": "Nujabes",
          "durationMs": 197000,
          "trackNumber": 8
        },
        {
          "id": "2791872422",
          "title": "A day by atmosphere supreme",
          "artist": "Nujabes",
          "durationMs": 240000,
          "trackNumber": 9
        },
        {
          "id": "2791872432",
          "title": "Next view",
          "artist": "Nujabes",
          "durationMs": 275000,
          "trackNumber": 10
        },
        {
          "id": "2791872442",
          "title": "Latitude -remix",
          "artist": "Nujabes",
          "durationMs": 236000,
          "trackNumber": 11
        },
        {
          "id": "2791872452",
          "title": "F.I.L.O.",
          "artist": "Nujabes",
          "durationMs": 211000,
          "trackNumber": 12
        },
        {
          "id": "2791872462",
          "title": "Summer Gypsy",
          "artist": "Nujabes",
          "durationMs": 259000,
          "trackNumber": 13
        },
        {
          "id": "2791872472",
          "title": "The Final View",
          "artist": "Nujabes",
          "durationMs": 215000,
          "trackNumber": 14
        },
        {
          "id": "2791872482",
          "title": "Peaceland",
          "artist": "Nujabes",
          "durationMs": 499000,
          "trackNumber": 15
        }
      ]
    }
  },
  "shelfSpecs": [
    {
      "key": "Tame Impala :: Currents",
      "bitDepth": 24,
      "sampleRate": 96000,
      "codec": "flac",
      "hires": true,
      "daysAgo": 0.2
    },
    {
      "key": "Daft Punk :: Random Access Memories",
      "bitDepth": 24,
      "sampleRate": 88200,
      "codec": "flac",
      "hires": true,
      "daysAgo": 1
    },
    {
      "key": "Radiohead :: In Rainbows",
      "bitDepth": 24,
      "sampleRate": 48000,
      "codec": "flac",
      "hires": true,
      "daysAgo": 2
    },
    {
      "key": "Kendrick Lamar :: To Pimp a Butterfly",
      "bitDepth": 24,
      "sampleRate": 96000,
      "codec": "flac",
      "hires": true,
      "daysAgo": 3
    },
    {
      "key": "Frank Ocean :: Blonde",
      "bitDepth": 24,
      "sampleRate": 44100,
      "codec": "flac",
      "hires": true,
      "daysAgo": 4
    },
    {
      "key": "Fleetwood Mac :: Rumours",
      "bitDepth": 24,
      "sampleRate": 96000,
      "codec": "flac",
      "hires": true,
      "daysAgo": 5
    },
    {
      "key": "Sade :: Love Deluxe",
      "bitDepth": 16,
      "sampleRate": 44100,
      "codec": "flac",
      "hires": false,
      "daysAgo": 6
    },
    {
      "key": "Miles Davis :: Kind of Blue",
      "bitDepth": 24,
      "sampleRate": 192000,
      "codec": "flac",
      "hires": true,
      "daysAgo": 7
    },
    {
      "key": "Gorillaz :: Demon Days",
      "bitDepth": 16,
      "sampleRate": 44100,
      "codec": "flac",
      "hires": false,
      "daysAgo": 8
    },
    {
      "key": "Nujabes :: Modal Soul",
      "bitDepth": 16,
      "sampleRate": 44100,
      "codec": "flac",
      "hires": false,
      "daysAgo": 9
    },
    {
      "key": "Pink Floyd :: The Dark Side of the Moon",
      "bitDepth": 24,
      "sampleRate": 96000,
      "codec": "flac",
      "hires": true,
      "daysAgo": 10
    },
    {
      "key": "Radiohead :: OK Computer",
      "bitDepth": 16,
      "sampleRate": 44100,
      "codec": "flac",
      "hires": false,
      "daysAgo": 11,
      "missingLastN": 2
    },
    {
      "key": "Daft Punk :: Discovery",
      "bitDepth": 16,
      "sampleRate": 44100,
      "codec": "flac",
      "hires": false,
      "daysAgo": 12
    },
    {
      "key": "Kendrick Lamar :: good kid, m.A.A.d city",
      "bitDepth": 16,
      "sampleRate": 44100,
      "codec": "flac",
      "hires": false,
      "daysAgo": 13
    }
  ]
};

const nowMs = () => Date.now();
const nowSec = () => Math.floor(Date.now() / 1000);

function daysAgoIso(days) {
  const d = new Date(Date.now() - days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

/**
 * Deterministic 256-bin FFT magnitude curve (dBFS) for Mastering Certificate spectra.
 */
function buildSpectrumBins(profile) {
  const bins = [];
  const count = 256;
  for (let i = 0; i < count; i += 1) {
    const x = i / (count - 1);
    const wave =
      Math.sin(i * 0.37) * 2.4 +
      Math.cos(i * 0.91) * 1.6 +
      Math.sin(i * 2.13) * 1.1;

    if (profile === 'hires_pass') {
      // Smooth full-band analog/digital roll-off out past 40 kHz
      const base = -18 - Math.pow(x, 0.78) * 58 + wave;
      bins.push(Number(Math.max(-108, Math.min(-6, base)).toFixed(1)));
    } else if (profile === 'cd_pass') {
      // Clean 16-bit/44.1 kHz energy up to ~20.8 kHz Nyquist anti-aliasing filter
      if (x < 0.92) {
        const base = -16 - Math.pow(x, 0.85) * 44 + wave;
        bins.push(Number(Math.max(-105, Math.min(-6, base)).toFixed(1)));
      } else {
        const drop = -60 - (x - 0.92) * 420 + wave * 0.4;
        bins.push(Number(Math.max(-112, drop).toFixed(1)));
      }
    } else if (profile === 'transcode_16k') {
      // Sharp brickwall cutoff at 16 kHz (typical 128 kbps MP3 transcode in FLAC)
      if (x < 0.71) {
        const base = -17 - Math.pow(x, 0.7) * 34 + wave;
        bins.push(Number(Math.max(-96, Math.min(-6, base)).toFixed(1)));
      } else if (x < 0.75) {
        const t = (x - 0.71) / 0.04;
        bins.push(Number((-48 - t * 56 + wave * 0.3).toFixed(1)));
      } else {
        bins.push(Number((-106 + wave * 0.35).toFixed(1)));
      }
    } else {
      // Zero-padded 24-bit / upsampled hi-res shelf above ~22 kHz
      if (x < 0.46) {
        const base = -17 - Math.pow(x / 0.46, 0.82) * 40 + wave;
        bins.push(Number(Math.max(-98, Math.min(-6, base)).toFixed(1)));
      } else if (x < 0.49) {
        const t = (x - 0.46) / 0.03;
        bins.push(Number((-54 - t * 50 + wave * 0.25).toFixed(1)));
      } else {
        bins.push(Number((-108 + wave * 0.25).toFixed(1)));
      }
    }
  }
  return bins;
}

const REPORT_HIRES_PASS = {
  verdict: 'Pass',
  reason: null,
  codec: 'flac',
  bit_depth: 24,
  sample_rate: 96000,
  md5_valid: true,
  zero_padded_ratio: 0.0,
  detected_cutoff_hz: 44800,
  cliff_drop_db: 6.2,
  upper_floor_db: -74.5,
  spectrum_bins_db: buildSpectrumBins('hires_pass'),
  max_freq_hz: 48000,
};

const REPORT_SUSPECT_TRANSCODE = {
  verdict: 'Fail',
  reason: 'FAKE_LOSSLESS_TRANSCODE: sharp brickwall roll-off at 16.0 kHz consistent with a 128 kbps lossy transcode inside a FLAC container.',
  codec: 'flac',
  bit_depth: 16,
  sample_rate: 44100,
  md5_valid: false,
  zero_padded_ratio: 0.0,
  detected_cutoff_hz: 16020,
  cliff_drop_db: 46.8,
  upper_floor_db: -105.6,
  spectrum_bins_db: buildSpectrumBins('transcode_16k'),
  max_freq_hz: 22050,
};

const REPORT_SUSPECT_UPSAMPLE = {
  verdict: 'Suspect',
  reason: 'FAKE_HIRES_UPSAMPLE: ultrasonic band above 22.0 kHz sits near the digital noise floor (-108 dBFS).',
  codec: 'flac',
  bit_depth: 24,
  sample_rate: 96000,
  md5_valid: true,
  zero_padded_ratio: 0.94,
  detected_cutoff_hz: 22050,
  cliff_drop_db: 38.4,
  upper_floor_db: -107.8,
  spectrum_bins_db: buildSpectrumBins('upsample_22k'),
  max_freq_hz: 48000,
};

// Build relational mock library in memory
const localArtists = [];
const artistByName = new Map();
const localAlbums = [];
const localTracks = [];
const albumByKey = new Map();
const albumById = new Map();
const trackById = new Map();
const missingGroups = [];

// Specific tracks flagged in Mastering Lab for balanced showcase health bar
const LOSSY_TRACK_KEYS = new Set([
  'Gorillaz :: Demon Days :: 6',
  'Gorillaz :: Demon Days :: 9',
  'Gorillaz :: Demon Days :: 12',
  'Radiohead :: OK Computer :: 3',
  'Radiohead :: OK Computer :: 7',
  'Sade :: Love Deluxe :: 4',
]);

const SUSPECT_TRACK_REPORTS = new Map([
  ['Nujabes :: Modal Soul :: 3', REPORT_SUSPECT_TRANSCODE],
  ['Nujabes :: Modal Soul :: 8', REPORT_SUSPECT_UPSAMPLE],
  ['Daft Punk :: Discovery :: 5', REPORT_SUSPECT_TRANSCODE],
]);

Object.keys(DATA.artists).forEach((name, idx) => {
  const meta = DATA.artists[name];
  const artist = {
    id: idx + 1,
    folder_name: name,
    display_name: name,
    deezer_id: meta.deezerId,
    mbid: null,
    itunes_id: null,
    image_url: meta.img,
    banner_path: null,
    track_discography: ['Daft Punk', 'Radiohead', 'Tame Impala', 'Kendrick Lamar', 'Frank Ocean', 'Nujabes'].includes(name),
    is_local_only: false,
    album_count: 0,
    track_count: 0,
    mp3_count: 0,
  };
  localArtists.push(artist);
  artistByName.set(name, artist);
});

let nextAlbumId = 1;
let nextTrackId = 1;
const baseTimeSec = nowSec();

for (const spec of DATA.shelfSpecs) {
  const meta = DATA.albums[spec.key];
  const artist = artistByName.get(meta.artist);
  const albumId = nextAlbumId++;
  const folderPath = `${LIBRARY_ROOT}/${meta.artist}/${meta.title}`;
  const missingCount = spec.missingLastN || 0;
  const ownedList = missingCount > 0 ? meta.tracks.slice(0, -missingCount) : meta.tracks;

  let flacCount = 0;
  let mp3Count = 0;
  let hiresCount = 0;

  for (const t of ownedList) {
    const trackKey = `${spec.key} :: ${t.trackNumber}`;
    const isLossy = LOSSY_TRACK_KEYS.has(trackKey);
    const suspectReport = SUSPECT_TRACK_REPORTS.get(trackKey) || null;
    const isHiRes = !isLossy && !suspectReport && spec.hires;
    const codec = isLossy ? 'mp3' : 'flac';
    const bitDepth = isLossy ? null : spec.bitDepth;
    const sampleRate = isLossy ? 44100 : spec.sampleRate;
    const bitrateKbps = isLossy ? 320 : Math.round((isHiRes ? 2850 : 940));
    const qualityTier = suspectReport
      ? 'suspect'
      : isLossy
        ? 'lossy_upgradeable'
        : isHiRes
          ? 'hires_verified'
          : 'cd_verified';

    const ext = isLossy ? 'mp3' : 'flac';
    const paddedNo = String(t.trackNumber).padStart(2, '0');
    const safeTitle = t.title.replace(/[/:*?"<>|]/g, '-');
    const filename = `${paddedNo} - ${safeTitle}.${ext}`;
    const durationSec = t.durationMs / 1000;
    const approxBytes = Math.round((bitrateKbps * 1000 * durationSec) / 8);

    if (isLossy) mp3Count += 1;
    else flacCount += 1;
    if (isHiRes) hiresCount += 1;

    const auditReport = suspectReport
      ? suspectReport
      : isHiRes
        ? REPORT_HIRES_PASS
        : null;

    const track = {
      id: nextTrackId++,
      album_id: albumId,
      artist_id: artist.id,
      artist_name: meta.artist,
      album_title: meta.title,
      file_path: `${folderPath}/${filename}`,
      filename,
      file_size: approxBytes,
      codec,
      bit_depth: bitDepth,
      sample_rate: sampleRate,
      bitrate_kbps: bitrateKbps,
      duration_ms: t.durationMs,
      title: t.title,
      track_number: t.trackNumber,
      disc_number: 1,
      isrc: null,
      quality_tier: qualityTier,
      audit_json: auditReport ? JSON.stringify(auditReport) : null,
    };
    localTracks.push(track);
    trackById.set(track.id, track);
    artist.track_count += 1;
    if (isLossy) artist.mp3_count += 1;
  }

  const album = {
    id: albumId,
    artist_id: artist.id,
    artist_name: meta.artist,
    folder_path: folderPath,
    title: meta.title,
    catalog_provider: 'deezer',
    catalog_id: meta.deezerId,
    release_type: 'album',
    release_year: meta.releaseYear,
    release_date: meta.releaseDate || null,
    expected_tracks: meta.nbTracks,
    owned_tracks: ownedList.length,
    effective_owned_tracks: ownedList.length,
    paired_album_ids: [],
    cover_path:
      spec.key === 'Miles Davis :: Kind of Blue' || spec.key === 'Nujabes :: Modal Soul'
        ? null
        : `${folderPath}/cover.jpg`,
    cover_url: meta.cover,
    auto_fill: true,
    artist_is_local_only: false,
    artist_track_discography: artist.track_discography,
    latest_mtime: Math.round(baseTimeSec - spec.daysAgo * 86400),
    flac_count: flacCount,
    wav_count: 0,
    mp3_count: mp3Count,
    hires_count: hiresCount,
    max_bit_depth: spec.bitDepth,
    max_sample_rate: spec.sampleRate,
    primary_codec: 'flac',
    quality_summary: spec.hires
      ? `${spec.bitDepth}/${Number((spec.sampleRate / 1000).toFixed(1))}`
      : 'FLAC',
  };

  localAlbums.push(album);
  albumByKey.set(spec.key, album);
  albumById.set(albumId, album);
  artist.album_count += 1;

  if (missingCount > 0) {
    const missingTracks = meta.tracks.slice(-missingCount).map((t) => ({
      catalog_track_id: t.id,
      catalog_album_id: meta.deezerId,
      artist_name: meta.artist,
      album_title: meta.title,
      release_type: 'album',
      cover_url: meta.cover,
      title: t.title,
      track_number: t.trackNumber,
      disc_number: 1,
      duration_ms: t.durationMs,
      isrc: null,
      preview_url: null,
      reason: 'incomplete_album',
      local_album_id: albumId,
      replace_local_track_id: null,
    }));
    missingGroups.push({
      catalog_album_id: meta.deezerId,
      artist_name: meta.artist,
      album_title: meta.title,
      release_type: 'album',
      release_date: meta.releaseDate,
      cover_url: meta.cover,
      owned_count: ownedList.length,
      total_count: meta.nbTracks,
      reason: 'incomplete_album',
      local_album_id: albumId,
      auto_fill: true,
      tracks: missingTracks,
    });
  }
}

// Only incomplete owned record in missingGroups so Highlights showcases OK Computer cleanly (no duplicate Kid A card)

// Add realistic sibling edition albums for Edition Stacking verification in Showcase Mock
for (const [baseKey, editionTitle, extraTrackTitles] of [
  [
    'Daft Punk :: Random Access Memories',
    'Random Access Memories (10th Anniversary Edition)',
    ['Horizon Ouverture', 'GLBTM (Studio Outtakes)', 'Infinity Repeating (2013 Demo)'],
  ],
  [
    'Tame Impala :: Currents',
    'Currents (Expanded Edition)',
    ['List of People (To Try and Forget About)', 'Powerlines', 'Taxi’s Here'],
  ],
]) {
  const base = albumByKey.get(baseKey);
  if (!base) continue;
  const artist = localArtists.find((a) => a.id === base.artist_id);
  const edId = nextAlbumId++;
  const edFolder = `${LIBRARY_ROOT}/${base.artist_name}/${editionTitle}`;
  const edTracks = extraTrackTitles.map((tt, idx) => {
    const tr = {
      id: nextTrackId++,
      album_id: edId,
      artist_id: base.artist_id,
      artist_name: base.artist_name,
      album_title: editionTitle,
      file_path: `${edFolder}/${String(idx + 1).padStart(2, '0')} - ${tt}.flac`,
      filename: `${String(idx + 1).padStart(2, '0')} - ${tt}.flac`,
      file_size: 42_000_000,
      codec: 'flac',
      bit_depth: 24,
      sample_rate: 96000,
      bitrate_kbps: 2800,
      duration_ms: 240_000 + idx * 31_000,
      title: tt,
      track_number: idx + 1,
      disc_number: 1,
      isrc: null,
      quality_tier: 'hires_verified',
      audit_json: JSON.stringify(REPORT_HIRES_PASS),
    };
    localTracks.push(tr);
    trackById.set(tr.id, tr);
    if (artist) artist.track_count += 1;
    return tr;
  });
  const edAlbum = {
    ...base,
    id: edId,
    folder_path: edFolder,
    title: editionTitle,
    owned_tracks: edTracks.length,
    effective_owned_tracks: edTracks.length,
    expected_tracks: edTracks.length,
    latest_mtime: base.latest_mtime + 120,
    cover_path: `${edFolder}/cover.jpg`,
  };
  localAlbums.push(edAlbum);
  albumById.set(edId, edAlbum);
  if (artist) artist.album_count += 1;
}


// In-memory mutable settings
let settings = {
  library_path: LIBRARY_ROOT,
  server_port: PORT,
  soulseek_username: 'alex_hi_fi',
  has_soulseek_password: true,
  listen_port: 50300,
  upnp_enabled: true,
  allow_lossy_fallback: false,
  prefer_hires_24bit: true,
  manual_source_selection: false,
  search_interval_ms: 1500,
  excluded_share_dirs: [],
  local_only_folders: [],
  launch_at_startup: false,
  minimize_to_tray_on_close: true,
  desktop_notifications_on_import: true,
  forensics_mode: 'smart',
  fetch_lyrics_on_import: true,
  max_concurrent_downloads: 3,
  min_peer_speed_kbps: 250,
  auto_clear_completed_mins: 0,
  filename_template: '{track:02} - {title}',
  remote_public_url: 'https://crate.example.com',
  remote_access_enabled: true,
  custom_titlebar: false,
  app_icon: 'icon1',
  live_media_local_enabled: true,
  live_media_apple_enabled: false,
  live_media_ytdlp_enabled: false,
  trash_retention_days: 14,
};

let trashMockState = {
  file_count: 4,
  total_bytes: 148200000,
  legacy_file_count: 2,
  legacy_total_bytes: 64500000,
};

// Rich grouped Downloads state (active FLAC transfer + verifying + completed groups for ambient cover strips)
const jobNow = nowSec();
function makeJob(partial) {
  return {
    target_disc_number: 1,
    target_duration_ms: 245000,
    catalog_album_id: null,
    catalog_track_id: null,
    replace_local_track_id: null,
    quality_ceiling_json: null,
    progress: 100,
    speed_bps: 0,
    chosen_peer: 'vinyl_archivist',
    chosen_remote_path: null,
    forensics_json: JSON.stringify(REPORT_HIRES_PASS),
    candidates_json: null,
    attempts: 1,
    error_msg: null,
    explicit_pick: false,
    created_at: jobNow - 600,
    updated_at: jobNow - 30,
    ...partial,
  };
}

let jobs = [
  // Active group: Radiohead - OK Computer (expanded by default)
  makeJob({
    id: 'job-okc-11',
    target_artist: 'Radiohead',
    target_album: 'OK Computer',
    target_track: DATA.albums['Radiohead :: OK Computer'].tracks[10]?.title || 'Lucky',
    target_track_number: 11,
    catalog_album_id: DATA.albums['Radiohead :: OK Computer'].deezerId,
    cover_url: DATA.albums['Radiohead :: OK Computer'].cover,
    status: 'downloading',
    progress: 68,
    speed_bps: 14_820_000,
    chosen_peer: 'flac_collector',
    chosen_remote_path: 'Music/Radiohead/OK Computer/11 - Lucky.flac',
    forensics_json: null,
    created_at: jobNow - 180,
    updated_at: jobNow - 2,
  }),
  makeJob({
    id: 'job-okc-12',
    target_artist: 'Radiohead',
    target_album: 'OK Computer',
    target_track: DATA.albums['Radiohead :: OK Computer'].tracks[11]?.title || 'The Tourist',
    target_track_number: 12,
    catalog_album_id: DATA.albums['Radiohead :: OK Computer'].deezerId,
    cover_url: DATA.albums['Radiohead :: OK Computer'].cover,
    status: 'verifying',
    progress: 100,
    speed_bps: 0,
    chosen_peer: 'flac_collector',
    chosen_remote_path: 'Music/Radiohead/OK Computer/12 - The Tourist.flac',
    forensics_json: null,
    created_at: jobNow - 210,
    updated_at: jobNow - 6,
  }),
  makeJob({
    id: 'job-okc-10',
    target_artist: 'Radiohead',
    target_album: 'OK Computer',
    target_track: DATA.albums['Radiohead :: OK Computer'].tracks[9]?.title || 'No Surprises',
    target_track_number: 10,
    catalog_album_id: DATA.albums['Radiohead :: OK Computer'].deezerId,
    cover_url: DATA.albums['Radiohead :: OK Computer'].cover,
    status: 'completed',
    chosen_peer: 'flac_collector',
    imported_path: `${LIBRARY_ROOT}/Radiohead/OK Computer/10 - No Surprises.flac`,
    created_at: jobNow - 290,
    updated_at: jobNow - 20,
  }),
  // Active group 2: Kendrick Lamar - DAMN.
  makeJob({
    id: 'job-damn-8',
    target_artist: 'Kendrick Lamar',
    target_album: 'DAMN.',
    target_track: DATA.albums['Kendrick Lamar :: DAMN.'].tracks[7]?.title || 'HUMBLE.',
    target_track_number: 8,
    catalog_album_id: DATA.albums['Kendrick Lamar :: DAMN.'].deezerId,
    cover_url: DATA.albums['Kendrick Lamar :: DAMN.'].cover,
    status: 'downloading',
    progress: 41,
    speed_bps: 9_150_000,
    chosen_peer: 'studio_tape_99',
    forensics_json: null,
    created_at: jobNow - 140,
    updated_at: jobNow - 3,
  }),
  makeJob({
    id: 'job-damn-7',
    target_artist: 'Kendrick Lamar',
    target_album: 'DAMN.',
    target_track: DATA.albums['Kendrick Lamar :: DAMN.'].tracks[6]?.title || 'PRIDE.',
    target_track_number: 7,
    catalog_album_id: DATA.albums['Kendrick Lamar :: DAMN.'].deezerId,
    cover_url: DATA.albums['Kendrick Lamar :: DAMN.'].cover,
    status: 'completed',
    chosen_peer: 'studio_tape_99',
    created_at: jobNow - 260,
    updated_at: jobNow - 45,
  }),
  // Completed groups (collapsed headers showcase subtle ambient blurred cover strips)
  ...[1, 2, 9].map((no) =>
    makeJob({
      id: `job-blonde-${no}`,
      target_artist: 'Frank Ocean',
      target_album: 'Blonde',
      target_track: DATA.albums['Frank Ocean :: Blonde'].tracks[no - 1]?.title || `Track ${no}`,
      target_track_number: no,
      catalog_album_id: DATA.albums['Frank Ocean :: Blonde'].deezerId,
      cover_url: DATA.albums['Frank Ocean :: Blonde'].cover,
      status: 'completed',
      chosen_peer: 'hi_fi_crate',
      created_at: jobNow - 900,
      updated_at: jobNow - 180,
    }),
  ),
  ...[2, 7, 11].map((no) =>
    makeJob({
      id: `job-rumours-${no}`,
      target_artist: 'Fleetwood Mac',
      target_album: 'Rumours',
      target_track: DATA.albums['Fleetwood Mac :: Rumours'].tracks[no - 1]?.title || `Track ${no}`,
      target_track_number: no,
      catalog_album_id: DATA.albums['Fleetwood Mac :: Rumours'].deezerId,
      cover_url: DATA.albums['Fleetwood Mac :: Rumours'].cover,
      status: 'completed',
      chosen_peer: 'vinyl_archivist',
      created_at: jobNow - 1400,
      updated_at: jobNow - 420,
    }),
  ),
  ...[1, 3].map((no) =>
    makeJob({
      id: `job-kob-${no}`,
      target_artist: 'Miles Davis',
      target_album: 'Kind of Blue',
      target_track: DATA.albums['Miles Davis :: Kind of Blue'].tracks[no - 1]?.title || `Track ${no}`,
      target_track_number: no,
      catalog_album_id: DATA.albums['Miles Davis :: Kind of Blue'].deezerId,
      cover_url: DATA.albums['Miles Davis :: Kind of Blue'].cover,
      status: 'completed',
      chosen_peer: 'analog_vault',
      created_at: jobNow - 2400,
      updated_at: jobNow - 900,
    }),
  ),
  ...[1, 7].map((no) =>
    makeJob({
      id: `job-currents-${no}`,
      target_artist: 'Tame Impala',
      target_album: 'Currents',
      target_track: DATA.albums['Tame Impala :: Currents'].tracks[no - 1]?.title || `Track ${no}`,
      target_track_number: no,
      catalog_album_id: DATA.albums['Tame Impala :: Currents'].deezerId,
      cover_url: DATA.albums['Tame Impala :: Currents'].cover,
      status: 'completed',
      chosen_peer: 'hi_fi_crate',
      created_at: jobNow - 3200,
      updated_at: jobNow - 1200,
    }),
  ),
];

// Mutable Remote Player state (defaults to null so Home starts uncluttered; updated via /api/v1/player/remote/report)
let remotePlayerState = {
  track: null,
  queue: [],
  queue_index: -1,
  position_ms: 0,
  duration_ms: 0,
  playing: false,
  active_device: null,
  updated_at: nowMs(),
  server_now_ms: nowMs(),
  mobile_connected: true,
};

// Mutable BYOK provider state (strictly demo hints, zero personal keys)
const BYOK_DISPLAY_NAMES = {
  fanart_tv: 'Fanart.tv',
  lastfm: 'Last.fm',
  genius: 'Genius',
  listenbrainz: 'ListenBrainz',
};
const byokState = {
  fanart_tv: { provider: 'fanart_tv', enabled: false, has_key: false, masked_hint: null },
  lastfm: { provider: 'lastfm', enabled: false, has_key: false, masked_hint: null },
  genius: { provider: 'genius', enabled: false, has_key: false, masked_hint: null },
  listenbrainz: { provider: 'listenbrainz', enabled: false, has_key: false, masked_hint: null },
};

function redactShowcaseKey(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return null;
  const tail = s.length >= 4 ? s.slice(-4) : s;
  return `••••${tail}`;
}

// Catalog helper builders
function toCatalogAlbumResult(key) {
  const m = DATA.albums[key];
  const loc = albumByKey.get(key) || null;
  return {
    provider: 'deezer',
    id: m.deezerId,
    title: m.title,
    artist_id: m.artistId,
    artist_name: m.artist,
    cover_url: m.cover,
    release_type: 'album',
    release_date: m.releaseDate,
    track_count: m.nbTracks,
    explicit: false,
    local_album_id: loc ? loc.id : null,
    owned_tracks: loc ? loc.owned_tracks : 0,
    deezer_id: m.deezerId,
  };
}

function toRecItem(key, reason) {
  const m = DATA.albums[key];
  return {
    provider: 'deezer',
    id: m.deezerId,
    title: m.title,
    artist_id: m.artistId,
    artist_name: m.artist,
    cover_url: m.cover,
    release_type: 'album',
    release_date: m.releaseDate,
    track_count: m.nbTracks,
    explicit: false,
    reason,
  };
}

const RECOMMENDED_KEYS = [
  ['Radiohead :: Kid A', 'Because you listen to In Rainbows'],
  ['Gorillaz :: Plastic Beach', 'Pairs with Demon Days'],
  ['Frank Ocean :: channel ORANGE', 'Essential companion to Blonde'],
  ['Tame Impala :: Lonerism', 'More from Tame Impala'],
  ['Pink Floyd :: Wish You Were Here', 'Pairs with Dark Side of the Moon'],
  ['Sade :: Diamond Life', 'Classic follow-up to Love Deluxe'],
  ['Miles Davis :: Bitches Brew', 'Deep cut from Miles Davis'],
  ['Nujabes :: Metaphorical Music', 'Pairs with Modal Soul'],
];

const DISCOGRAPHY_GAP_KEYS = [
  ['Daft Punk :: Homework', 'Missing from Daft Punk'],
  ['Daft Punk :: Alive 2007', 'Live classic from Daft Punk'],
  ['Radiohead :: The Bends', 'Missing from Radiohead'],
  ['Radiohead :: A Moon Shaped Pool', 'Missing from Radiohead'],
  ['Kendrick Lamar :: DAMN.', 'Missing from Kendrick Lamar'],
  ['Tame Impala :: The Slow Rush', 'Missing from Tame Impala'],
];

const RADAR_SPECS = [
  { key: 'Kendrick Lamar :: GNX', daysAgo: 4 },
  { key: 'Tame Impala :: The Slow Rush', daysAgo: 12 },
  { key: 'Daft Punk :: TRON: Legacy', daysAgo: 21 },
  { key: 'Fleetwood Mac :: Tusk', daysAgo: 31 },
];

// Generate valid silent MPEG-1 Layer III MP3 stream buffer cached by duration bucket
// MPEG-1 Layer III, 32 kbps, 44100 Hz, mono => 104 bytes per frame (26.122 ms/frame).
// Wait: 8 kHz MPEG-2.5 Layer III @ 8 kbps => 72 bytes per frame (72 ms/frame), ~1 KB/sec!
const silentMp3Cache = new Map();
function getSilentMp3Buffer(durationMs = 240_000) {
  const clampedSec = Math.max(10, Math.min(600, Math.round(durationMs / 1000)));
  if (silentMp3Cache.has(clampedSec)) return silentMp3Cache.get(clampedSec);
  // MPEG-2.5 Layer III, no CRC, 8 kbps (idx 1), 11025 Hz (idx 0 => 576 samples / 11025 = 52.2449 ms, frameLen = 72*8000/11025 = 52 bytes)
  // Better universal support: MPEG-2 Layer III, 16 kbps (idx 2), 22050 Hz (idx 0), mono => frameLen = 72*16000/22050 = 52 bytes, 26.122 ms/frame
  // Using padded-free MPEG-1 Layer III 32 kbps 44100 Hz mono: 0xFF 0xFB 0x10 0xC4, frameSize = 104 bytes (1152/44100 = 26.12245 ms/frame)
  const frame = Buffer.alloc(104, 0);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x10;
  frame[3] = 0xc4;
  // Side info bytes zeroed => clean silent L3 frame
  const frames = Math.max(1, Math.round(clampedSec / (1152 / 44100)));
  const buf = Buffer.concat(Array.from({ length: frames }, () => frame));
  silentMp3Cache.set(clampedSec, buf);
  return buf;
}

// Find catalog album by Deezer ID
function findCatalogAlbumKeyById(id) {
  for (const [k, v] of Object.entries(DATA.albums)) {
    if (v.deezerId === String(id)) return k;
  }
  return null;
}

function corsHeaders(req) {
  return {
    'Access-Control-Allow-Origin': req.headers.origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
  };
}

function sendJson(req, res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...corsHeaders(req),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendRedirect(req, res, location) {
  res.writeHead(302, {
    ...corsHeaders(req),
    Location: location,
    'Cache-Control': 'public, max-age=3600',
  });
  res.end();
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

let mockUndoLog = [];
let mockResolvedDupTrackIds = new Set();

function buildMockDuplicateGroups() {
  const flacTracks = localTracks.filter(
    (t) => t.codec === 'flac' && !mockResolvedDupTrackIds.has(t.id),
  );
  const groups = [];
  if (flacTracks.length >= 2) {
    const k1 = flacTracks[0];
    const dupId1 = 900001;
    if (!mockResolvedDupTrackIds.has(dupId1)) {
      groups.push({
        group_id: `dup_${k1.id}_${dupId1}`,
        match_kind: 'acoustic',
        similarity: 0.962,
        recommended_keeper_id: k1.id,
        keeper_reason: 'True lossless FLAC over MP3',
        reclaimable_bytes: 7_420_000,
        tracks: [
          {
            track_id: k1.id,
            album_id: k1.album_id,
            artist_id: k1.artist_id,
            artist_name: k1.artist_name,
            album_title: k1.album_title,
            title: k1.title,
            file_path: k1.file_path,
            filename: k1.filename,
            file_size: k1.file_size,
            codec: k1.codec,
            bit_depth: k1.bit_depth,
            sample_rate: k1.sample_rate,
            bitrate_kbps: k1.bitrate_kbps,
            duration_ms: k1.duration_ms,
            quality_tier: k1.quality_tier,
            integrity_status: 'ok',
            dr_score: 12,
            fake_24bit: false,
            upsampled: false,
            is_recommended_keeper: true,
          },
          {
            track_id: dupId1,
            album_id: k1.album_id,
            artist_id: k1.artist_id,
            artist_name: k1.artist_name,
            album_title: `${k1.album_title} (Old MP3 Rip)`,
            title: k1.title,
            file_path: `${LIBRARY_ROOT}\\${k1.artist_name}\\Old Rip\\${k1.title}.mp3`,
            filename: `${k1.title}.mp3`,
            file_size: 7_420_000,
            codec: 'mp3',
            bit_depth: null,
            sample_rate: 44100,
            bitrate_kbps: 320,
            duration_ms: (k1.duration_ms || 210000) + 420,
            quality_tier: 'lossy_upgradeable',
            integrity_status: 'ok',
            dr_score: 8,
            fake_24bit: false,
            upsampled: false,
            is_recommended_keeper: false,
          },
        ],
      });
    }
  }
  return groups;
}

function getAuditSummary() {
  const lossyTracks = localTracks.filter((t) => t.quality_tier === 'lossy_upgradeable');
  const rawSuspect = localTracks.filter((t) => t.quality_tier === 'suspect');
  const corruptedTracks = localTracks
    .filter((t) => t.codec === 'flac' && t.quality_tier !== 'suspect')
    .slice(0, 2)
    .map((t, idx) => ({
      ...t,
      quality_tier: 'suspect',
      integrity_status: idx === 0 ? 'md5_mismatch' : 'truncated',
    }));
  const corruptedIdSet = new Set(corruptedTracks.map((t) => t.id));
  const suspectTracks = rawSuspect.filter((t) => !corruptedIdSet.has(t.id));
  return {
    total_tracks: localTracks.length,
    mp3_tracks: lossyTracks,
    lossy_tracks: lossyTracks,
    wav_tracks: [],
    corrupted_count: corruptedTracks.length,
    corrupted_tracks: corruptedTracks,
    suspect_tracks: suspectTracks,
    // Balanced curated lossless library ratio (68 Hi-Res + 79 Verified + 6 Lossy + 3 Suspect + 2 Corrupted)
    verified_hires_count: 68,
    verified_cd_count: 79,
    unverified_flac_count: 0,
    best_available_count: 0,
    best_available_tracks: [],
  };
}

function getLibraryStats() {
  const totalBytes = localTracks.reduce((acc, t) => acc + t.file_size, 0);
  const flacCount = localTracks.filter((t) => t.codec === 'flac').length;
  const mp3Count = localTracks.filter((t) => t.codec === 'mp3').length;
  const hiresCount = localTracks.filter((t) => t.quality_tier === 'hires_verified').length;
  return {
    total_artists: localArtists.length,
    total_albums: localAlbums.length,
    total_tracks: localTracks.length,
    flac_count: flacCount,
    mp3_count: mp3Count,
    wav_count: 0,
    other_count: 0,
    hires_count: hiresCount,
    lossy_upgradeable_count: mp3Count,
    local_only_artists: 0,
    tracked_discography_artists: localArtists.filter((a) => a.track_discography).length,
    library_path: LIBRARY_ROOT,
    total_size_bytes: totalBytes,
    last_scan_at: nowSec() - 180,
  };
}

function getCatalogArtistDetail(deezerId) {
  const foundName = Object.keys(DATA.artists).find((n) => DATA.artists[n].deezerId === String(deezerId));
  if (!foundName) return null;
  const artistMeta = DATA.artists[foundName];
  const localArtist = artistByName.get(foundName) || null;
  const albumKeys = Object.keys(DATA.albums)
    .filter((k) => DATA.albums[k].artist === foundName)
    .sort((a, b) => DATA.albums[b].releaseYear - DATA.albums[a].releaseYear);
  const albums = albumKeys.map(toCatalogAlbumResult);

  // Build up to 15 top_tracks (mix of owned local tracks + unowned catalog tracks)
  const topTracks = [];
  for (const key of albumKeys) {
    const meta = DATA.albums[key];
    const loc = albumByKey.get(key) || null;
    const locTracks = loc ? localTracks.filter((t) => t.album_id === loc.id) : [];
    for (const t of meta.tracks) {
      if (topTracks.length >= 15) break;
      const matched = locTracks.find((lt) => lt.track_number === t.trackNumber) || null;
      topTracks.push({
        provider: 'deezer',
        id: String(t.id),
        title: t.title,
        artist_name: t.artist || meta.artist,
        artists: [t.artist || meta.artist],
        album_id: meta.deezerId,
        album_title: meta.title,
        cover_url: meta.cover,
        duration_ms: t.durationMs,
        track_number: t.trackNumber,
        disc_number: 1,
        isrc: null,
        preview_url: null,
        explicit: false,
        local_track_id: matched && topTracks.length % 2 === 0 ? matched.id : null,
        local_quality_tier: matched && topTracks.length % 2 === 0 ? matched.quality_tier : null,
        local_codec: matched && topTracks.length % 2 === 0 ? matched.codec : null,
      });
    }
    if (topTracks.length >= 15) break;
  }

  // Build 83 singles on Daft Punk (deezerId === '27') to verify prolific Singles & EPs rendering
  const singles = [];
  if (String(artistMeta.deezerId) === '27') {
    const coverFallback = albums[0]?.cover_url ?? artistMeta.img;
    for (let i = 1; i <= 83; i += 1) {
      const year = 2025 - Math.floor((i - 1) / 10);
      const month = String(((i - 1) % 12) + 1).padStart(2, '0');
      singles.push({
        provider: 'deezer',
        id: `9900${i}`,
        title: `Archive Single #${String(i).padStart(2, '0')}`,
        artist_id: artistMeta.deezerId,
        artist_name: foundName,
        cover_url: coverFallback,
        release_type: 'single',
        release_date: `${year}-${month}-01`,
        track_count: i % 5 === 0 ? 3 : 1,
        explicit: false,
        local_album_id: null,
        owned_tracks: 0,
      });
    }
  }

  // Related artists ("Fans Also Like")
  const relatedArtists = Object.keys(DATA.artists)
    .filter((n) => n !== foundName)
    .slice(0, 10)
    .map((n) => {
      const m = DATA.artists[n];
      const loc = artistByName.get(n) || null;
      return {
        provider: 'deezer',
        id: m.deezerId,
        name: n,
        image_url: m.img,
        local_artist_id: loc ? loc.id : null,
        in_library: Boolean(loc),
        track_discography: Boolean(loc?.track_discography),
      };
    });

  return {
    artist: {
      provider: 'deezer',
      id: artistMeta.deezerId,
      name: foundName,
      image_url: artistMeta.img,
      local_artist_id: localArtist ? localArtist.id : null,
      in_library: Boolean(localArtist),
      track_discography: Boolean(localArtist?.track_discography),
    },
    albums,
    eps: [],
    singles,
    extras: [],
    top_tracks: topTracks,
    related_artists: relatedArtists,
  };
}

function getCatalogAlbumDetail(deezerId, localAlbumIdParam) {
  const key = findCatalogAlbumKeyById(deezerId);
  if (!key) return null;
  const meta = DATA.albums[key];
  const loc = localAlbumIdParam
    ? albumById.get(Number(localAlbumIdParam)) || albumByKey.get(key) || null
    : albumByKey.get(key) || null;
  const locTracks = loc ? localTracks.filter((t) => t.album_id === loc.id) : [];

  return {
    album: toCatalogAlbumResult(key),
    tracks: meta.tracks.map((t) => {
      const matched = locTracks.find((lt) => lt.track_number === t.trackNumber) || null;
      return {
        provider: 'deezer',
        id: t.id,
        title: t.title,
        artist_name: t.artist || meta.artist,
        artists: [t.artist || meta.artist],
        album_id: meta.deezerId,
        album_title: meta.title,
        cover_url: meta.cover,
        duration_ms: t.durationMs,
        track_number: t.trackNumber,
        disc_number: 1,
        isrc: null,
        preview_url: null,
        explicit: false,
        local_track_id: matched ? matched.id : null,
        local_quality_tier: matched ? matched.quality_tier : null,
        local_codec: matched ? matched.codec : null,
      };
    }),
  };
}

let mockGenreAliases = [
  { raw_genre: 'Alt-Rock', canonical_genre: 'Alternative Rock' },
  { raw_genre: 'Hip-Hop/Rap', canonical_genre: 'Hip-Hop' },
];

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  const parsed = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const path = parsed.pathname;

  // Health & Updater
  if (path === '/api/v1/health') {
    return sendJson(req, res, 200, { ok: true, app: 'crate', version: SHOWCASE_VERSION });
  }
  if (path === '/api/v1/updater/check') {
    return sendJson(req, res, 200, {
      current_version: SHOWCASE_VERSION,
      available: false,
      version: null,
      notes: null,
      pub_date: null,
      error: null,
    });
  }

  // Settings & Pairing
  if (path === '/api/v1/settings' && req.method === 'GET') {
    return sendJson(req, res, 200, settings);
  }
  if (path === '/api/v1/settings' && req.method === 'PATCH') {
    const body = await readJsonBody(req);
    const { soulseek_password, ...rest } = body || {};
    settings = { ...settings, ...rest };
    if (typeof soulseek_password === 'string' && soulseek_password.length > 0) {
      settings.has_soulseek_password = true;
    }
    return sendJson(req, res, 200, settings);
  }
  if (path === '/api/v1/remote/pairing') {
    return sendJson(req, res, 200, {
      url: settings.remote_public_url,
      token: 'showcase-demo-token-not-real',
      remote_access_enabled: true,
      server_port: PORT,
    });
  }
  if (path === '/api/v1/soulseek/health') {
    return sendJson(req, res, 200, {
      uploading_slots: 1,
      upload_slots_limit: 3,
      upload_speed_bps: 384000,
      upload_speed_limit_kib: 0,
      shared_dirs_count: 16,
      shared_files_count: 6287,
      files_uploaded_session: 4,
      listen_port: 2234,
      upnp_ok: false,
      port_status: 'closed',
      status_label: 'Port Closed',
      hint: 'Forward TCP port 2234 on your router or enable UPnP so more peers can connect.',
    });
  }
  if (path === '/api/v1/slskd/status') {
    return sendJson(req, res, 200, {
      installed: true,
      running: true,
      paused_by_user: false,
      connected: true,
      logged_in: true,
      username_configured: true,
      listen_port: settings.listen_port,
      upnp_enabled: true,
      upnp_mapped: true,
      upnp_error: null,
      shared_directories: [LIBRARY_ROOT],
      error: null,
    });
  }

  // Library
  if (path === '/api/v1/library/stats') {
    return sendJson(req, res, 200, getLibraryStats());
  }
  if (path === '/api/v1/library/scan' && req.method === 'POST') {
    return sendJson(req, res, 200, { started: true });
  }
  if (path === '/api/v1/library/artists' && req.method === 'GET') {
    const q = (parsed.searchParams.get('q') || '').trim().toLowerCase();
    const list = q
      ? localArtists.filter((a) => a.display_name.toLowerCase().includes(q))
      : localArtists;
    return sendJson(req, res, 200, list);
  }
  let m = path.match(/^\/api\/v1\/library\/artists\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    const artist = localArtists.find((a) => a.id === id);
    if (!artist) return sendJson(req, res, 404, { error: 'Artist not found' });
    if (req.method === 'PATCH') {
      const body = await readJsonBody(req);
      Object.assign(artist, body);
      return sendJson(req, res, 200, artist);
    }
    const albums = localAlbums.filter((a) => a.artist_id === id);
    return sendJson(req, res, 200, { artist, albums });
  }
  if (path === '/api/v1/library/albums' && req.method === 'GET') {
    const q = (parsed.searchParams.get('q') || '').trim().toLowerCase();
    const sort = parsed.searchParams.get('sort') || 'recent';
    const limit = Number(parsed.searchParams.get('limit') || 0);
    let list = [...localAlbums];
    if (q) {
      list = list.filter(
        (a) =>
          a.title.toLowerCase().includes(q) || a.artist_name.toLowerCase().includes(q),
      );
    }
    if (sort === 'alpha') {
      list.sort((a, b) => a.title.localeCompare(b.title));
    } else if (sort === 'year') {
      list.sort((a, b) => (b.release_year || 0) - (a.release_year || 0));
    } else if (sort === 'incomplete') {
      list.sort(
        (a, b) =>
          (b.expected_tracks || 0) -
          b.owned_tracks -
          ((a.expected_tracks || 0) - a.owned_tracks),
      );
    } else {
      list.sort((a, b) => b.latest_mtime - a.latest_mtime);
    }
    if (limit > 0) list = list.slice(0, limit);
    return sendJson(req, res, 200, list);
  }
  m = path.match(/^\/api\/v1\/library\/albums\/(\d+)\/pairs$/);
  if (m) {
    return sendJson(req, res, 200, { pairs: [], candidates: [] });
  }
  m = path.match(/^\/api\/v1\/library\/albums\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    const album = albumById.get(id);
    if (!album) return sendJson(req, res, 404, { error: 'Album not found' });
    if (req.method === 'PATCH') {
      const body = await readJsonBody(req);
      Object.assign(album, body);
      return sendJson(req, res, 200, album);
    }
    const tracks = localTracks.filter((t) => t.album_id === id);
    return sendJson(req, res, 200, { album, tracks });
  }
  if (path === '/api/v1/library/tracks/page' && req.method === 'GET') {
    const sort = (parsed.searchParams.get('sort') || 'recent').toLowerCase();
    const dir = (parsed.searchParams.get('dir') || (sort === 'recent' ? 'desc' : 'asc')).toLowerCase();
    const limit = Math.max(1, Math.min(250, Number(parsed.searchParams.get('limit') || 100)));
    const q = (parsed.searchParams.get('q') || '').trim().toLowerCase();
    const missingCover = parsed.searchParams.get('missing_cover') === 'true';
    const yearMin = parsed.searchParams.get('year_min') ? Number(parsed.searchParams.get('year_min')) : null;
    const yearMax = parsed.searchParams.get('year_max') ? Number(parsed.searchParams.get('year_max')) : null;
    const cursorRaw = parsed.searchParams.get('cursor');

    let rows = localTracks.map((t) => {
      const alb = albumById.get(t.album_id);
      return {
        track: t,
        mtime: alb ? alb.latest_mtime + t.id : t.id,
        hasLocalCover: Boolean(alb?.cover_path),
        releaseYear: alb?.release_year ?? null,
      };
    });
    if (q) {
      rows = rows.filter(
        ({ track: t }) =>
          t.title.toLowerCase().includes(q) ||
          t.artist_name.toLowerCase().includes(q) ||
          t.album_title.toLowerCase().includes(q),
      );
    }
    if (missingCover) {
      rows = rows.filter((r) => !r.hasLocalCover);
    }
    if (yearMin != null && Number.isFinite(yearMin)) {
      rows = rows.filter((r) => r.releaseYear != null && r.releaseYear >= yearMin);
    }
    if (yearMax != null && Number.isFinite(yearMax)) {
      rows = rows.filter((r) => r.releaseYear != null && r.releaseYear <= yearMax);
    }
    const valOf = (r) => {
      if (sort === 'title') return r.track.title.toLowerCase();
      if (sort === 'artist') return r.track.artist_name.toLowerCase();
      if (sort === 'album') return r.track.album_title.toLowerCase();
      if (sort === 'duration') return r.track.duration_ms ?? 0;
      return r.mtime;
    };
    rows.sort((a, b) => {
      const va = valOf(a);
      const vb = valOf(b);
      const cmp =
        typeof va === 'number' && typeof vb === 'number'
          ? va - vb
          : String(va).localeCompare(String(vb));
      const d = cmp !== 0 ? cmp : a.track.id - b.track.id;
      return dir === 'asc' ? d : -d;
    });
    const totalCount = rows.length;
    if (cursorRaw) {
      try {
        const cur = JSON.parse(Buffer.from(cursorRaw, 'hex').toString('utf8'));
        if (cur && cur.sort === sort && cur.dir === dir) {
          rows = rows.filter((r) => {
            const v = valOf(r);
            const cv = cur.v;
            const cmp =
              typeof v === 'number' && typeof cv === 'number'
                ? v - cv
                : String(v).localeCompare(String(cv));
            if (dir === 'asc') {
              return cmp > 0 || (cmp === 0 && r.track.id > cur.id);
            }
            return cmp < 0 || (cmp === 0 && r.track.id < cur.id);
          });
        }
      } catch {
        // ignore invalid cursor
      }
    }
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    let nextCursor = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({ sort, dir, v: valOf(last), id: last.track.id }),
        'utf8',
      ).toString('hex');
    }
    return sendJson(req, res, 200, {
      items: pageRows.map((r) => r.track),
      next_cursor: nextCursor,
      total_count: totalCount,
    });
  }
  if (path === '/api/v1/library/shelves' && req.method === 'GET') {
    const today = new Date();
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const dd = String(today.getDate()).padStart(2, '0');
    const thisYear = today.getFullYear();
    const otdCandidates = [
      albumByKey.get('Daft Punk :: Discovery'),
      albumByKey.get('Tame Impala :: Currents'),
    ].filter(Boolean);
    const onThisDay = otdCandidates.map((alb, idx) => {
      const yr = idx === 0 ? thisYear - 20 : thisYear - 10;
      const yearsAgo = thisYear - yr;
      return {
        album_id: alb.id,
        artist_id: alb.artist_id,
        title: alb.title,
        artist_name: alb.artist_name,
        release_date: `${yr}-${mm}-${dd}`,
        release_year: yr,
        years_ago: yearsAgo,
        exact_match: true,
        is_milestone: yearsAgo % 5 === 0,
        cover_path: alb.cover_path,
        cover_url: alb.cover_url,
        owned_tracks: alb.owned_tracks,
      };
    });
    const rfCandidates = [
      albumByKey.get('Fleetwood Mac :: Rumours'),
      albumByKey.get('Sade :: Love Deluxe'),
    ].filter(Boolean);
    const recentlyForgotten = rfCandidates.map((alb, idx) => {
      const sample = localTracks.find((t) => t.album_id === alb.id) || null;
      const days = 215 + idx * 48;
      return {
        album_id: alb.id,
        artist_id: alb.artist_id,
        title: alb.title,
        artist_name: alb.artist_name,
        cover_path: alb.cover_path,
        cover_url: alb.cover_url,
        release_year: alb.release_year,
        play_count: 14 - idx * 5,
        last_played_at: Math.floor(Date.now() / 1000) - days * 86400,
        days_since_played: days,
        sample_track_id: sample ? sample.id : null,
        sample_track_title: sample ? sample.title : null,
      };
    });
    const missingCoverIds = localAlbums
      .filter((a) => !a.cover_path)
      .map((a) => a.id);
    return sendJson(req, res, 200, {
      on_this_day: onThisDay,
      recently_forgotten: recentlyForgotten,
      missing_covers: {
        count: missingCoverIds.length,
        album_ids: missingCoverIds,
      },
    });
  }
  if (path === '/api/v1/library/duplicates' && req.method === 'GET') {
    const groups = buildMockDuplicateGroups();
    const reclaimable = groups.reduce((acc, g) => acc + g.reclaimable_bytes, 0);
    return sendJson(req, res, 200, {
      status: {
        running: false,
        total: localTracks.length,
        processed: localTracks.length,
        cached_hits: localTracks.length,
        fingerprinted: 0,
        group_count: groups.length,
        reclaimable_bytes: reclaimable,
        current_file: null,
        started_at: nowSec() - 40,
        finished_at: nowSec() - 38,
        last_error: null,
      },
      groups,
    });
  }
  if (path === '/api/v1/library/duplicates/scan' && req.method === 'POST') {
    const groups = buildMockDuplicateGroups();
    return sendJson(req, res, 200, {
      started: true,
      already_running: false,
      status: {
        running: false,
        total: localTracks.length,
        processed: localTracks.length,
        cached_hits: localTracks.length,
        fingerprinted: 0,
        group_count: groups.length,
        reclaimable_bytes: groups.reduce((acc, g) => acc + g.reclaimable_bytes, 0),
        current_file: null,
        started_at: nowSec(),
        finished_at: nowSec(),
        last_error: null,
      },
    });
  }
  if (path === '/api/v1/library/duplicates/resolve' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const resolutions = Array.isArray(body?.resolutions) ? body.resolutions : [];
    const removeIds = resolutions.flatMap((r) =>
      Array.isArray(r.remove_track_ids) ? r.remove_track_ids : [],
    );
    if (!body?.dry_run) {
      for (const rid of removeIds) mockResolvedDupTrackIds.add(Number(rid));
      const undoId = `undo-${nowMs()}`;
      mockUndoLog.push({ id: undoId, removeIds });
      return sendJson(req, res, 200, {
        dry_run: false,
        undo_id: undoId,
        moved_count: removeIds.length,
        preserved_lyrics_count: removeIds.length > 0 ? 1 : 0,
        freed_bytes: removeIds.length * 7_420_000,
        preview_files: [],
        errors: [],
      });
    }
    return sendJson(req, res, 200, {
      dry_run: true,
      undo_id: null,
      moved_count: removeIds.length,
      preserved_lyrics_count: 0,
      freed_bytes: removeIds.length * 7_420_000,
      preview_files: [],
      errors: [],
    });
  }
  if (path === '/api/v1/library/undo' && req.method === 'POST') {
    const last = mockUndoLog.pop();
    const restored = last ? last.removeIds.length : 0;
    if (last) {
      for (const rid of last.removeIds) mockResolvedDupTrackIds.delete(Number(rid));
    }
    return sendJson(req, res, 200, {
      ok: true,
      undo_id: last?.id || 'undo-none',
      action_type: 'duplicate_resolve',
      summary: `Restored ${restored} files`,
      restored_count: restored,
      errors: [],
    });
  }
  if (path === '/api/v1/library/batch/trash' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const trackIds = Array.isArray(body?.track_ids) ? body.track_ids : [];
    const albumIds = Array.isArray(body?.album_ids) ? body.album_ids : [];
    const matched = localTracks.filter(
      (t) => trackIds.includes(t.id) || albumIds.includes(t.album_id),
    );
    const undoId = `undo-batch-${nowMs()}`;
    if (!body?.dry_run) {
      mockUndoLog.push({ id: undoId, removeIds: matched.map((t) => t.id) });
    }
    return sendJson(req, res, 200, {
      dry_run: Boolean(body?.dry_run),
      undo_id: body?.dry_run ? null : undoId,
      track_count: matched.length,
      moved_count: body?.dry_run ? 0 : matched.length,
      freed_bytes: matched.reduce((acc, t) => acc + t.file_size, 0),
      sample_titles: matched.slice(0, 6).map((t) => `${t.artist_name} — ${t.title}`),
      errors: [],
    });
  }
  if (path === '/api/v1/library/batch/tags' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const trackIds = Array.isArray(body?.track_ids) ? body.track_ids : [];
    const albumIds = Array.isArray(body?.album_ids) ? body.album_ids : [];
    const matched = localTracks.filter(
      (t) => trackIds.includes(t.id) || albumIds.includes(t.album_id),
    );
    const fields = [];
    if (body?.genre) fields.push(`Genre: ${body.genre}`);
    if (body?.year) fields.push(`Year: ${body.year}`);
    if (body?.album_artist) fields.push(`Album Artist: ${body.album_artist}`);
    return sendJson(req, res, 200, {
      dry_run: Boolean(body?.dry_run),
      track_count: matched.length,
      updated_count: body?.dry_run ? 0 : matched.length,
      failed_count: 0,
      fields,
      sample_titles: matched.slice(0, 6).map((t) => `${t.artist_name} — ${t.title}`),
      results: body?.dry_run
        ? []
        : matched.map((t) => ({ track_id: t.id, title: t.title, ok: true, error: null })),
    });
  }
  if (path === '/api/v1/library/tracks') {
    const q = (parsed.searchParams.get('q') || '').trim().toLowerCase();
    const list = q
      ? localTracks.filter(
          (t) =>
            t.title.toLowerCase().includes(q) ||
            t.artist_name.toLowerCase().includes(q) ||
            t.album_title.toLowerCase().includes(q),
        )
      : localTracks.slice(0, 50);
    return sendJson(req, res, 200, list);
  }
  if (path === '/api/v1/library/reveal' && req.method === 'POST') {
    return sendJson(req, res, 200, { ok: true, path: LIBRARY_ROOT });
  }

  // Artwork redirects (Deezer CDN serves Access-Control-Allow-Origin: *)
  m = path.match(/^\/api\/v1\/artwork\/album\/(\d+)$/);
  if (m) {
    const album = albumById.get(Number(m[1]));
    if (!album?.cover_url) return sendJson(req, res, 404, { error: 'Artwork not found' });
    return sendRedirect(req, res, album.cover_url);
  }
  m = path.match(/^\/api\/v1\/artwork\/artist\/(\d+)$/);
  if (m) {
    const artist = localArtists.find((a) => a.id === Number(m[1]));
    if (!artist?.image_url) return sendJson(req, res, 404, { error: 'Artist artwork not found' });
    return sendRedirect(req, res, artist.image_url);
  }

  // Silent Range-capable MP3 stream for realistic desktop/mobile playback UI
  m = path.match(/^\/api\/v1\/stream\/local\/(\d+)$/);
  if (m) {
    const track = trackById.get(Number(m[1]));
    const buf = getSilentMp3Buffer(track?.duration_ms || 240_000);
    const range = req.headers.range;
    if (range) {
      const rm = /bytes=(\d*)-(\d*)/.exec(range);
      const start = rm && rm[1] ? Number(rm[1]) : 0;
      const end = rm && rm[2] ? Math.min(buf.length - 1, Number(rm[2])) : buf.length - 1;
      res.writeHead(206, {
        ...corsHeaders(req),
        'Content-Type': 'audio/mpeg',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${buf.length}`,
        'Content-Length': String(Math.max(0, end - start + 1)),
      });
      return res.end(buf.subarray(start, end + 1));
    }
    res.writeHead(200, {
      ...corsHeaders(req),
      'Content-Type': 'audio/mpeg',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(buf.length),
    });
    return res.end(buf);
  }

  // Live media (disabled in showcase so static Retina covers stay crisp)
  if (path === '/api/v1/media/resolve') {
    return sendJson(req, res, 200, {
      available: false,
      url: null,
      mime: null,
      media_kind: null,
      source: null,
    });
  }
  if (path === '/api/v1/media/cache/stats') {
    return sendJson(req, res, 200, {
      file_count: 0,
      total_bytes: 0,
      miss_count: 0,
      ytdlp_available: false,
    });
  }

  // Catalog
  if (path === '/api/v1/catalog/recommendations') {
    return sendJson(req, res, 200, {
      generated_at: nowSec(),
      recommended: RECOMMENDED_KEYS.map(([k, r]) => toRecItem(k, r)),
      discography_gaps: DISCOGRAPHY_GAP_KEYS.map(([k, r]) => toRecItem(k, r)),
    });
  }
  if (path === '/api/v1/catalog/explore') {
    return sendJson(req, res, 200, {
      generated_at: nowSec(),
      albums_for_you: RECOMMENDED_KEYS.map(([k, r]) => toRecItem(k, r)),
      artists_to_explore: Object.keys(DATA.artists).slice(0, 6).map((name) => {
        const meta = DATA.artists[name];
        const loc = artistByName.get(name);
        return {
          provider: 'deezer',
          id: meta.deezerId,
          name,
          image_url: meta.img,
          reason: 'In your rotation',
          local_artist_id: loc ? loc.id : null,
          in_library: Boolean(loc),
          track_discography: Boolean(loc?.track_discography),
        };
      }),
      new_releases: RADAR_SPECS.map(({ key }) => toRecItem(key, 'New release')),
      heavy_rotation: DATA.shelfSpecs.slice(0, 6).map((s) => toRecItem(s.key, 'Heavy rotation')),
      discography_gaps: DISCOGRAPHY_GAP_KEYS.map(([k, r]) => toRecItem(k, r)),
      seed_artists: ['Daft Punk', 'Tame Impala', 'Radiohead', 'Kendrick Lamar'],
    });
  }
  if (path === '/api/v1/catalog/search' || path === '/api/v1/catalog/search/stream') {
    const rawQ = (parsed.searchParams.get('q') || '').trim();
    const q = rawQ.toLowerCase();
    const isAppleUrl = /^https?:\/\/music\.apple\.com\//i.test(rawQ);
    const matchedArtists = Object.keys(DATA.artists)
      .filter((n) => !q || isAppleUrl || n.toLowerCase().includes(q))
      .slice(0, isAppleUrl ? 1 : 12)
      .map((name) => {
        const meta = DATA.artists[name];
        const loc = artistByName.get(name);
        return {
          provider: 'deezer',
          id: meta.deezerId,
          name,
          image_url: meta.img,
          local_artist_id: loc ? loc.id : null,
          in_library: Boolean(loc),
          track_discography: Boolean(loc?.track_discography),
        };
      });
    const matchedAlbums = Object.keys(DATA.albums)
      .filter((k) => {
        if (!q || isAppleUrl) return true;
        const a = DATA.albums[k];
        return a.title.toLowerCase().includes(q) || a.artist.toLowerCase().includes(q);
      })
      .slice(0, isAppleUrl ? 1 : 20)
      .map(toCatalogAlbumResult);
    const matchedTracks = [];
    for (const k of Object.keys(DATA.albums)) {
      const a = DATA.albums[k];
      for (const tr of a.tracks || []) {
        const hit =
          !q ||
          isAppleUrl ||
          tr.title.toLowerCase().includes(q) ||
          (tr.artist || a.artist).toLowerCase().includes(q) ||
          a.title.toLowerCase().includes(q);
        if (!hit) continue;
        const locAlb = albumByKey.get(k);
        const locTr = locAlb
          ? localTracks.find((lt) => lt.album_id === locAlb.id && lt.track_number === tr.trackNumber)
          : null;
        matchedTracks.push({
          provider: 'deezer',
          id: String(tr.id),
          title: tr.title,
          artist_name: tr.artist || a.artist,
          album_id: String(a.deezerId),
          album_title: a.title,
          cover_url: a.cover,
          duration_ms: tr.durationMs || 210000,
          track_number: tr.trackNumber || 1,
          disc_number: 1,
          isrc: null,
          preview_url: null,
          explicit: false,
          local_track_id: locTr ? locTr.id : null,
          local_quality_tier: locTr ? locTr.quality_tier : null,
          local_codec: locTr ? locTr.codec : null,
          rank: 900000 - matchedTracks.length * 15000,
        });
        if (matchedTracks.length >= 12) break;
      }
      if (matchedTracks.length >= 12) break;
    }
    const urlIntent =
      isAppleUrl && matchedAlbums[0]
        ? {
            source: 'apple_music',
            kind: 'album',
            provider: matchedAlbums[0].provider,
            id: matchedAlbums[0].id,
            title: matchedAlbums[0].title,
            subtitle: matchedAlbums[0].artist_name,
            image_url: matchedAlbums[0].cover_url,
            local_id: matchedAlbums[0].local_album_id,
            album_id: matchedAlbums[0].id,
          }
        : null;
    if (path === '/api/v1/catalog/search/stream') {
      res.writeHead(200, {
        ...corsHeaders(req),
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      });
      const chunk = {
        stage: urlIntent ? 'url_intent' : 'deezer',
        query: rawQ,
        corrected_query: null,
        artists: matchedArtists,
        albums: matchedAlbums,
        tracks: matchedTracks,
        url_intent: urlIntent,
        done: true,
        elapsed_ms: 8,
      };
      res.end(`${JSON.stringify(chunk)}\n`);
      return;
    }
    return sendJson(req, res, 200, {
      query: rawQ,
      corrected_query: null,
      artists: matchedArtists,
      albums: matchedAlbums,
      tracks: matchedTracks,
      url_intent: urlIntent,
    });
  }
  if (path === '/api/v1/catalog/artist/resolve') {
    const name = (parsed.searchParams.get('name') || '').trim().toLowerCase();
    const matched = Object.keys(DATA.artists)
      .filter((n) => n.toLowerCase().includes(name))
      .map((n) => {
        const meta = DATA.artists[n];
        const loc = artistByName.get(n);
        return {
          provider: 'deezer',
          id: meta.deezerId,
          name: n,
          image_url: meta.img,
          local_artist_id: loc ? loc.id : null,
          in_library: Boolean(loc),
          track_discography: Boolean(loc?.track_discography),
        };
      });
    return sendJson(req, res, 200, matched);
  }
  m = path.match(/^\/api\/v1\/catalog\/artist\/([^/]+)\/([^/]+)\/stream$/);
  if (m) {
    const detail = getCatalogArtistDetail(decodeURIComponent(m[2]));
    if (!detail) return sendJson(req, res, 404, { error: 'Artist not found' });
    res.writeHead(200, {
      ...corsHeaders(req),
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    });
    res.end(`${JSON.stringify({ stage: 'merged', detail, done: true, elapsed_ms: 4 })}\n`);
    return;
  }
  m = path.match(/^\/api\/v1\/catalog\/artist\/([^/]+)\/([^/]+)$/);
  if (m) {
    const detail = getCatalogArtistDetail(decodeURIComponent(m[2]));
    if (!detail) return sendJson(req, res, 404, { error: 'Artist not found' });
    return sendJson(req, res, 200, detail);
  }
  m = path.match(/^\/api\/v1\/catalog\/album\/([^/]+)\/([^/]+)$/);
  if (m) {
    const detail = getCatalogAlbumDetail(
      decodeURIComponent(m[2]),
      parsed.searchParams.get('local_album_id'),
    );
    if (!detail) return sendJson(req, res, 404, { error: 'Album not found' });
    return sendJson(req, res, 200, detail);
  }
  if (path === '/api/v1/catalog/preview') {
    return sendJson(req, res, 200, {
      available: false,
      preview_url: null,
      source: null,
      expires_at: null,
      status: 'unavailable',
    });
  }
  if (path === '/api/v1/telemetry/play' && req.method === 'POST') {
    return sendJson(req, res, 200, { ok: true, id: 1 });
  }

  // Collector's Stats, Quick Dig, Genre Aliases & Export (v2.4.9 / v2.5.0)
  if (path === '/api/v1/stats/overview' && req.method === 'GET') {
    const range = (parsed.searchParams.get('range') || 'all').toLowerCase();
    const scale = range === '7d' ? 0.08 : range === '30d' ? 0.25 : range === 'year' ? 0.72 : 1;
    const topArtists = localArtists.slice(0, 8).map((a, idx) => {
      const basePlays = Math.max(8, Math.round((168 - idx * 18) * scale));
      const extPlays = range === 'all' ? Math.round(basePlays * 0.35) : 0;
      const recordedPlays = Math.max(1, basePlays - extPlays);
      const mins = Math.round(basePlays * 3.8 * 10) / 10;
      return {
        artist_key: a.display_name.toLowerCase(),
        artist_name: a.display_name,
        artist: a.display_name,
        local_artist_id: a.id,
        play_count: recordedPlays + extPlays,
        recorded_plays: recordedPlays,
        external_plays: extPlays,
        total_duration_ms: Math.round(mins * 60_000),
        total_minutes: mins,
      };
    });
    const topAlbums = localAlbums.slice(0, 8).map((al, idx) => {
      const basePlays = Math.max(5, Math.round((112 - idx * 11) * scale));
      const extPlays = range === 'all' ? Math.round(basePlays * 0.3) : 0;
      const recordedPlays = Math.max(1, basePlays - extPlays);
      const mins = Math.round(basePlays * 4.1 * 10) / 10;
      return {
        album_key: `${al.artist_name.toLowerCase()}::${al.title.toLowerCase()}`,
        album_title: al.title,
        artist_name: al.artist_name,
        artist: al.artist_name,
        album_id: al.id,
        play_count: recordedPlays + extPlays,
        recorded_plays: recordedPlays,
        external_plays: extPlays,
        total_duration_ms: Math.round(mins * 60_000),
        total_minutes: mins,
      };
    });
    const topTracks = localAlbums.slice(0, 6).map((al, idx) => {
      const basePlays = Math.max(4, Math.round((54 - idx * 6) * scale));
      const mins = Math.round(basePlays * 3.9 * 10) / 10;
      return {
        track_title: `${al.title} (Track ${idx + 1})`,
        artist_name: al.artist_name,
        artist: al.artist_name,
        album_title: al.title,
        track_id: idx + 1,
        album_id: al.id,
        play_count: basePlays,
        recorded_plays: basePlays,
        external_plays: 0,
        total_duration_ms: Math.round(mins * 60_000),
        total_minutes: mins,
      };
    });
    const hourWeights = [
      18, 12, 6, 3, 2, 4, 9, 16, 22, 28, 31, 36, 40, 34, 38, 44, 48, 52, 58, 64, 72, 86, 94, 46,
    ];
    const hours = hourWeights.map((w, hour) => {
      const plays = Math.max(1, Math.round(w * scale));
      const mins = Math.round(plays * 3.7 * 10) / 10;
      return { hour, plays, total_duration_ms: Math.round(mins * 60_000), total_minutes: mins };
    });
    const dowLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dow = dowLabels.map((label, idx) => {
      const plays = Math.max(4, Math.round((68 + (idx === 5 || idx === 6 ? 34 : idx * 6)) * scale));
      const mins = Math.round(plays * 3.7 * 10) / 10;
      return { dow: idx, label, plays, total_duration_ms: Math.round(mins * 60_000), total_minutes: mins };
    });
    const decadeMap = new Map();
    for (const al of localAlbums) {
      const y = al.release_year || 2020;
      const decade = Math.floor(y / 10) * 10;
      const cur = decadeMap.get(decade) || {
        decade,
        label: `${decade}s`,
        album_count: 0,
        track_count: 0,
        play_count: 0,
      };
      cur.album_count += 1;
      cur.track_count += al.owned_tracks || 10;
      cur.play_count += Math.max(3, Math.round(((al.owned_tracks || 10) * 3.2) * scale));
      decadeMap.set(decade, cur);
    }
    const era_curve = Array.from(decadeMap.values()).sort((a, b) => a.decade - b.decade);

    const aliasMap = new Map(
      mockGenreAliases.map((a) => [a.raw_genre.trim().toLowerCase(), a.canonical_genre.trim()]),
    );
    const rawGenres = [
      { raw: 'Alternative Rock', tracks: 142, albums: 12, plays: 310 },
      { raw: 'Alt-Rock', tracks: 46, albums: 4, plays: 92 },
      { raw: 'Electronic', tracks: 118, albums: 9, plays: 274 },
      { raw: 'Hip-Hop/Rap', tracks: 84, albums: 7, plays: 245 },
      { raw: 'Indie Pop', tracks: 68, albums: 6, plays: 158 },
      { raw: 'Ambient', tracks: 54, albums: 5, plays: 132 },
    ];
    const genreAgg = new Map();
    for (const g of rawGenres) {
      const canon = aliasMap.get(g.raw.toLowerCase()) || g.raw;
      const cur = genreAgg.get(canon) || {
        genre: canon,
        track_count: 0,
        album_count: 0,
        play_count: 0,
        raw_variants: [],
      };
      cur.track_count += g.tracks;
      cur.album_count += g.albums;
      cur.play_count += Math.round(g.plays * scale);
      if (!cur.raw_variants.includes(g.raw)) cur.raw_variants.push(g.raw);
      genreAgg.set(canon, cur);
    }
    const top_genres = Array.from(genreAgg.values()).sort((a, b) => b.track_count - a.track_count);

    const totalRecorded = hours.reduce((s, h) => s + h.plays, 0);
    const totalExternal = range === 'all' ? 312 : 0;
    const totalMinutes = Math.round((totalRecorded + totalExternal) * 3.8 * 10) / 10;

    return sendJson(req, res, 200, {
      range,
      generated_at: nowSec(),
      listening: {
        total_plays: totalRecorded + totalExternal,
        recorded_plays: totalRecorded,
        external_plays: totalExternal,
        all_time_external_plays: 312,
        total_duration_ms: Math.round(totalMinutes * 60_000),
        total_listening_minutes: totalMinutes,
        unique_artists: localArtists.length,
        unique_albums: localAlbums.length,
        unique_tracks: localAlbums.reduce((s, al) => s + (al.owned_tracks || 0), 0),
        top_artists: topArtists,
        top_albums: topAlbums,
        top_tracks: topTracks,
        hours,
        dow,
        rising_obsessions: topArtists.slice(1, 4).map((a, i) => ({
          artist_key: a.artist_key,
          artist_name: a.artist_name,
          artist: a.artist_name,
          local_artist_id: a.local_artist_id,
          plays_14d: 26 - i * 4,
          plays_90d: 44 - i * 6,
          baseline_14d_avg: 6.8,
          velocity_pct: 382 - i * 54,
        })),
        recently_forgotten: topArtists.slice(4, 7).map((a, i) => ({
          artist_key: a.artist_key,
          artist_name: a.artist_name,
          artist: a.artist_name,
          local_artist_id: a.local_artist_id,
          total_plays: 64 - i * 9,
          last_played_at: nowSec() - (68 + i * 21) * 86_400,
          days_since_last_play: 68 + i * 21,
        })),
        album_vs_track_ratio: {
          full_album_sessions: Math.max(2, Math.round(42 * scale)),
          track_jumper_sessions: Math.max(1, Math.round(24 * scale)),
          total_sessions: Math.max(3, Math.round(66 * scale)),
          full_album_ratio_pct: 63.6,
          track_jumper_ratio_pct: 36.4,
          classification: 'Full-Album Listener',
        },
        monthly_top_artists: ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'].map(
          (month, i) => {
            const a = topArtists[i % Math.max(1, topArtists.length)] || {
              artist_key: 'radiohead',
              artist_name: 'Radiohead',
              local_artist_id: 1,
            };
            return {
              month,
              artist_key: a.artist_key,
              artist_name: a.artist_name,
              artist: a.artist_name,
              local_artist_id: a.local_artist_id,
              play_count: 52 + i * 7,
              total_duration_ms: (52 + i * 7) * 228_000,
            };
          },
        ),
      },
      collector: {
        library_growth: {
          total_artists: localArtists.length,
          total_albums: localAlbums.length,
          total_tracks: localAlbums.reduce((s, al) => s + (al.owned_tracks || 0), 0),
          total_size_bytes: 28_400_000_000,
          monthly_additions: [
            { month: '2026-09', tracks_added: 64, cumulative_tracks: 310, bytes_added: 2_100_000_000 },
            { month: '2026-10', tracks_added: 82, cumulative_tracks: 392, bytes_added: 2_800_000_000 },
            { month: '2026-11', tracks_added: 58, cumulative_tracks: 450, bytes_added: 1_950_000_000 },
            { month: '2026-12', tracks_added: 74, cumulative_tracks: 524, bytes_added: 2_540_000_000 },
          ],
        },
        upgrades_completed: {
          total_upgrades: Math.max(3, Math.round(38 * scale)),
          timeline: [
            { month: '2026-10', count: 11 },
            { month: '2026-11', count: 14 },
            { month: '2026-12', count: 13 },
          ],
          recent_ledger: localAlbums.slice(0, 5).map((al, i) => ({
            job_id: `upg-${i + 1}`,
            artist: al.artist_name,
            album: al.title,
            title: `${al.title} · Master Track ${i + 1}`,
            imported_path: `/Music/${al.artist_name}/${al.title}/0${i + 1}.flac`,
            imported_at: nowSec() - (i + 1) * 86_400 * 2,
            codec: 'FLAC',
            quality_tier: i % 2 === 0 ? 'hi_res' : 'lossless_cd',
            bit_depth: i % 2 === 0 ? 24 : 16,
            sample_rate: i % 2 === 0 ? 96000 : 44100,
            album_id: al.id,
          })),
        },
        fakes_blocked: {
          total_fakes_blocked: Math.max(2, Math.round(14 * scale)),
          rejected_hashes_count: 9,
          peer_fake_strikes_total: 14,
          peer_fake_count_total: 14,
          shadow_banned_peers: 3,
        },
        corrupted_files_healed: {
          healed_count: Math.max(1, Math.round(6 * scale)),
          currently_corrupted_count: 0,
          verified_ok_count: 486,
        },
        sonic_averages: {
          avg_dr14: 11.2,
          avg_lufs: -12.4,
          avg_true_peak_db: -0.8,
          hires_pct: 34.5,
          lossless_pct: 91.2,
          hires_tracks: 168,
          lossless_tracks: 444,
          measured_dr_tracks: 412,
          measured_lufs_tracks: 412,
        },
        era_curve,
        top_genres,
        collaborator_mvp: topArtists.slice(2, 6).map((a, i) => ({
          artist: a.artist_name,
          artist_key: a.artist_key,
          local_artist_id: a.local_artist_id,
          collaboration_tracks: 7 - i,
          total_plays: 42 - i * 8,
          co_credited_with: topArtists
            .filter((o) => o.artist_key !== a.artist_key)
            .slice(0, 2)
            .map((o) => o.artist_name),
        })),
        bpm_energy_by_hour: [
          { hour: 7, avg_bpm: 108, min_bpm: 96, max_bpm: 120, sample_count: 6, dominant_key: 'C maj' },
          { hour: 10, avg_bpm: 118, min_bpm: 104, max_bpm: 132, sample_count: 10, dominant_key: 'G maj' },
          { hour: 14, avg_bpm: 124, min_bpm: 112, max_bpm: 136, sample_count: 14, dominant_key: 'A min' },
          { hour: 18, avg_bpm: 116, min_bpm: 100, max_bpm: 128, sample_count: 16, dominant_key: 'D min' },
          { hour: 21, avg_bpm: 98, min_bpm: 84, max_bpm: 112, sample_count: 22, dominant_key: 'F min' },
          { hour: 23, avg_bpm: 86, min_bpm: 74, max_bpm: 96, sample_count: 18, dominant_key: 'E min' },
        ],
        has_bpm_data: true,
      },
    });
  }

  if (path === '/api/v1/stats/quick-dig' && req.method === 'GET') {
    const rawHour = Number(parsed.searchParams.get('hour'));
    const hour = Number.isFinite(rawHour) ? ((Math.floor(rawHour) % 24) + 24) % 24 : new Date().getHours();
    const vibeLabel =
      hour >= 23 || hour <= 4
        ? 'Late Night Rotation'
        : hour <= 11
          ? 'Morning Energy'
          : hour <= 16
            ? 'Afternoon Focus'
            : 'Evening Wind-Down';
    const suggestions = localArtists.slice(0, 5).map((a, i) => ({
      title: a.display_name,
      subtitle: i === 2 ? `Rising obsession · 340% velocity` : `${vibeLabel} · ${38 - i * 6} plays`,
      kind: i === 2 ? 'rising_obsession' : 'time_of_day',
      vibe_label: vibeLabel,
      query: a.display_name,
      artist: a.display_name,
      artist_id: a.id,
      album_id: null,
      genre: null,
    }));
    return sendJson(req, res, 200, { hour, vibe_label: vibeLabel, suggestions });
  }

  if (path === '/api/v1/stats/genre-aliases' && req.method === 'GET') {
    return sendJson(req, res, 200, mockGenreAliases);
  }
  if (path === '/api/v1/stats/genre-aliases' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const raw_genre = String(body?.raw_genre || '').trim();
    const canonical_genre = String(body?.canonical_genre || '').trim();
    if (!raw_genre || !canonical_genre) {
      return sendJson(req, res, 400, { error: 'raw_genre and canonical_genre are required' });
    }
    const existingIdx = mockGenreAliases.findIndex(
      (a) => a.raw_genre.toLowerCase() === raw_genre.toLowerCase(),
    );
    if (existingIdx >= 0) {
      mockGenreAliases[existingIdx] = { raw_genre, canonical_genre };
    } else {
      mockGenreAliases.push({ raw_genre, canonical_genre });
    }
    return sendJson(req, res, 200, { ok: true, raw_genre, canonical_genre });
  }
  if (path.startsWith('/api/v1/stats/genre-aliases/') && req.method === 'DELETE') {
    const raw = decodeURIComponent(path.slice('/api/v1/stats/genre-aliases/'.length)).trim();
    const before = mockGenreAliases.length;
    mockGenreAliases = mockGenreAliases.filter((a) => a.raw_genre.toLowerCase() !== raw.toLowerCase());
    return sendJson(req, res, 200, { ok: true, deleted: mockGenreAliases.length < before, raw_genre: raw });
  }
  if (path === '/api/v1/stats/export' && req.method === 'GET') {
    const fmt = (parsed.searchParams.get('format') || 'listenbrainz_json').toLowerCase();
    if (fmt === 'csv') {
      const csv = [
        'played_at_iso,artist_name,album_title,track_title,listen_duration_ms,source',
        ...localAlbums.slice(0, 5).map(
          (al, i) =>
            `"2026-12-2${i}T21:15:00Z","${al.artist_name}","${al.title}","Track ${i + 1}",224000,"local"`,
        ),
      ].join('\n');
      res.writeHead(200, {
        ...corsHeaders(req),
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="crate-listening-history.csv"',
      });
      return res.end(csv);
    }
    const lbJson = JSON.stringify(
      {
        payload: {
          count: 5,
          listens: localAlbums.slice(0, 5).map((al, i) => ({
            listened_at: nowSec() - (i + 1) * 3600,
            track_metadata: {
              artist_name: al.artist_name,
              release_name: al.title,
              track_name: `Track ${i + 1}`,
            },
          })),
        },
      },
      null,
      2,
    );
    res.writeHead(200, {
      ...corsHeaders(req),
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="crate-listenbrainz-export.json"',
    });
    return res.end(lbJson);
  }

  // Radar & Missing
  if (path === '/api/v1/radar/new-drops' || path === '/api/v1/radar/refresh') {
    return sendJson(req, res, 200, {
      generated_at: nowSec(),
      followed_artists: localArtists.filter((a) => a.track_discography).length,
      releases: RADAR_SPECS.map(({ key, daysAgo }) => {
        const meta = DATA.albums[key];
        const locArtist = artistByName.get(meta.artist);
        return {
          provider: 'deezer',
          id: meta.deezerId,
          title: meta.title,
          artist_id: meta.artistId,
          artist_name: meta.artist,
          local_artist_id: locArtist ? locArtist.id : 1,
          cover_url: meta.cover,
          release_type: 'album',
          release_date: daysAgoIso(daysAgo),
          days_ago: daysAgo,
          track_count: meta.nbTracks,
          explicit: false,
        };
      }),
    });
  }
  if (path === '/api/v1/radar/dismiss' && req.method === 'POST') {
    return sendJson(req, res, 200, { ok: true });
  }
  if (path === '/api/v1/missing/summary' || path === '/api/v1/missing/scan') {
    const total = missingGroups.reduce((acc, g) => acc + g.tracks.length, 0);
    return sendJson(req, res, 200, { total_missing_tracks: total, groups: missingGroups });
  }
  if (path === '/api/v1/missing/diagnostics') {
    return sendJson(req, res, 200, {
      generated_at: nowSec(),
      total_groups: missingGroups.length,
      total_missing_tracks: missingGroups.reduce((acc, g) => acc + g.tracks.length, 0),
      reason_counts: { not_in_library: 6 },
      items: [],
      markdown: '# Missing Diagnostics\n\nAll tracked records are up to date.',
    });
  }

  // Audit / Mastering
  if (path === '/api/v1/audit/summary') {
    return sendJson(req, res, 200, getAuditSummary());
  }
  m = path.match(/^\/api\/v1\/audit\/track\/(\d+)$/);
  if (m && req.method === 'POST') {
    const track = trackById.get(Number(m[1]));
    if (!track) return sendJson(req, res, 404, { error: 'Track not found' });
    const report = track.audit_json ? JSON.parse(track.audit_json) : REPORT_HIRES_PASS;
    return sendJson(req, res, 200, { track, report });
  }
  if (path === '/api/v1/audit/batch' && req.method === 'POST') {
    return sendJson(req, res, 200, { audited: 0 });
  }
  if (path === '/api/v1/audit/integrity-sweep' && req.method === 'GET') {
    return sendJson(req, res, 200, {
      running: false,
      cancelled: false,
      total: localTracks.length,
      processed: localTracks.length,
      skipped: 0,
      ok_count: localTracks.length - 2,
      no_md5_crc_ok_count: 0,
      corrupt_count: 0,
      md5_mismatch_count: 1,
      truncated_count: 1,
      current_file: null,
      started_at: nowSec() - 120,
      finished_at: nowSec() - 115,
    });
  }
  if (path === '/api/v1/audit/integrity-sweep' && req.method === 'POST') {
    return sendJson(req, res, 200, {
      started: false,
      already_running: false,
      status: {
        running: false,
        cancelled: false,
        total: localTracks.length,
        processed: localTracks.length,
        skipped: 0,
        ok_count: localTracks.length - 2,
        no_md5_crc_ok_count: 0,
        corrupt_count: 0,
        md5_mismatch_count: 1,
        truncated_count: 1,
        current_file: null,
        started_at: nowSec(),
        finished_at: nowSec(),
      },
    });
  }

  // Downloads
  if (path === '/api/v1/downloads' && req.method === 'GET') {
    return sendJson(req, res, 200, jobs);
  }
  if (path === '/api/v1/downloads/enqueue' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const items = Array.isArray(body?.items) ? body.items : [];
    const created = items.map((item, i) =>
      makeJob({
        id: `job-new-${nowMs()}-${i}`,
        target_artist: item.target_artist || 'Artist',
        target_album: item.target_album || 'Album',
        target_track: item.target_track || 'Track',
        target_track_number: item.target_track_number ?? null,
        cover_url: item.cover_url ?? null,
        status: 'queued',
        progress: 0,
        speed_bps: 0,
        forensics_json: null,
        created_at: nowSec(),
        updated_at: nowSec(),
      }),
    );
    jobs = [...created, ...jobs];
    return sendJson(req, res, 200, { queued: created.length, jobs: created });
  }
  if (path === '/api/v1/downloads/clear-completed' && req.method === 'POST') {
    jobs = jobs.filter((j) => j.status !== 'completed');
    return sendJson(req, res, 200, { ok: true });
  }
  if (path === '/api/v1/downloads/clear-failed' && req.method === 'POST') {
    jobs = jobs.filter((j) => j.status !== 'failed');
    return sendJson(req, res, 200, { ok: true });
  }
  if (path === '/api/v1/downloads/peers' && req.method === 'GET') {
    return sendJson(req, res, 200, [
      {
        username: 'flac_collector',
        avg_speed_bps: 14_820_000,
        completed_count: 42,
        stall_count: 0,
        fake_count: 0,
        reject_count: 0,
        cooldown_until: 0,
        is_cooled_down: false,
        last_seen: nowSec() - 5,
      },
      {
        username: 'hi_fi_crate',
        avg_speed_bps: 11_200_000,
        completed_count: 27,
        stall_count: 0,
        fake_count: 0,
        reject_count: 0,
        cooldown_until: 0,
        is_cooled_down: false,
        last_seen: nowSec() - 120,
      },
    ]);
  }
  m = path.match(/^\/api\/v1\/downloads\/([^/]+)\/(retry|approve)$/);
  if (m && req.method === 'POST') {
    const id = decodeURIComponent(m[1]);
    const action = m[2];
    const job = jobs.find((j) => j.id === id);
    if (!job) return sendJson(req, res, 404, { error: 'Job not found' });
    job.status = action === 'approve' ? 'completed' : 'queued';
    job.updated_at = nowSec();
    return sendJson(req, res, 200, job);
  }
  m = path.match(/^\/api\/v1\/downloads\/([^/]+)$/);
  if (m && req.method === 'DELETE') {
    const id = decodeURIComponent(m[1]);
    jobs = jobs.filter((j) => j.id !== id);
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  // Remote Player Connect
  if (path === '/api/v1/player/remote' && req.method === 'GET') {
    return sendJson(req, res, 200, {
      ...remotePlayerState,
      server_now_ms: nowMs(),
    });
  }
  if (path === '/api/v1/player/remote/report' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const now = nowMs();
    remotePlayerState = {
      track: body.track ?? null,
      queue: Array.isArray(body.queue) ? body.queue : [],
      queue_index: typeof body.queue_index === 'number' ? body.queue_index : -1,
      position_ms: typeof body.position_ms === 'number' ? body.position_ms : 0,
      duration_ms: typeof body.duration_ms === 'number' ? body.duration_ms : 0,
      playing: Boolean(body.playing),
      active_device: body.track ? body.device || 'mobile' : null,
      updated_at: now,
      server_now_ms: now,
      mobile_connected: true,
    };
    return sendJson(req, res, 200, remotePlayerState);
  }
  if (path === '/api/v1/player/remote/command' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (body.command === 'pause') remotePlayerState.playing = false;
    else if (body.command === 'play') remotePlayerState.playing = true;
    else if (body.command === 'toggle') remotePlayerState.playing = !remotePlayerState.playing;
    else if (body.command === 'seek' && typeof body.position_ms === 'number') {
      remotePlayerState.position_ms = body.position_ms;
    } else if (body.command === 'stop') {
      remotePlayerState.playing = false;
      remotePlayerState.track = null;
      remotePlayerState.active_device = null;
    }
    remotePlayerState.updated_at = nowMs();
    remotePlayerState.server_now_ms = nowMs();
    return sendJson(req, res, 200, { ok: true, state: remotePlayerState });
  }

  // OS-Native BYOK Integrations (Demo / Showcase Mock — zero personal keys)
  if (path === '/api/v1/integrations/byok' && req.method === 'GET') {
    return sendJson(req, res, 200, {
      providers: Object.values(byokState),
    });
  }
  m = path.match(/^\/api\/v1\/integrations\/byok\/([^/]+)\/test$/);
  if (m && req.method === 'POST') {
    const provider = decodeURIComponent(m[1]);
    if (!byokState[provider]) {
      return sendJson(req, res, 400, { error: 'unsupported_provider' });
    }
    const body = await readJsonBody(req);
    const rawKey = typeof body?.api_key === 'string' ? body.api_key.trim() : '';
    const hasEffectiveKey = rawKey.length >= 4 || byokState[provider].has_key;
    const label = BYOK_DISPLAY_NAMES[provider] || provider;
    if (!hasEffectiveKey) {
      return sendJson(req, res, 200, {
        ok: false,
        message: `Enter a valid ${label} key (at least 4 characters) to test connection.`,
      });
    }
    return sendJson(req, res, 200, {
      ok: true,
      message: `${label} connection verified (showcase mock).`,
    });
  }
  m = path.match(/^\/api\/v1\/integrations\/byok\/([^/]+)$/);
  if (m && req.method === 'POST') {
    const provider = decodeURIComponent(m[1]);
    const entry = byokState[provider];
    if (!entry) {
      return sendJson(req, res, 400, { error: 'unsupported_provider' });
    }
    const body = await readJsonBody(req);
    if (typeof body?.enabled === 'boolean') {
      entry.enabled = body.enabled;
    }
    if (typeof body?.api_key === 'string' && body.api_key.trim().length > 0) {
      entry.has_key = true;
      entry.masked_hint = redactShowcaseKey(body.api_key);
    }
    return sendJson(req, res, 200, entry);
  }
  if (m && req.method === 'DELETE') {
    const provider = decodeURIComponent(m[1]);
    const entry = byokState[provider];
    if (!entry) {
      return sendJson(req, res, 400, { error: 'unsupported_provider' });
    }
    entry.enabled = false;
    entry.has_key = false;
    entry.masked_hint = null;
    return sendJson(req, res, 200, entry);
  }

  // System Diagnostics, Onboarding Auto-Detect, Backup Export/Restore & Folder Picker (Zero Personal Data)
  if (path === '/api/v1/system/diagnostics' && req.method === 'GET') {
    const activeByok = Object.values(byokState)
      .filter((p) => p.enabled)
      .map((p) => p.provider);
    const data = {
      generated_at: new Date().toISOString(),
      os: 'windows',
      arch: 'x86_64',
      crate_version: SHOWCASE_VERSION,
      rust_version: '1.86.0',
      tauri_version: '2.3.1',
      tray_backend: 'windows-tray',
      db: {
        file_size_bytes: 18_432_000,
        journal_mode: 'wal',
        wal_mode: true,
      },
      library: {
        artists: localArtists.length,
        albums: localAlbums.length,
        tracks: localTracks.length,
        corrupted_count: 0,
        suspect_count: 1,
      },
      soulseek: {
        port: settings.listen_port || 50300,
        upnp_ok: Boolean(settings.upnp_enabled),
        share_health_label: 'Open & Sharing',
      },
      byok_enabled_providers: activeByok,
    };
    const markdown = [
      '# Crate Diagnostic Report',
      '',
      `- **Generated (UTC):** ${data.generated_at}`,
      `- **Crate Version:** ${data.crate_version}`,
      `- **Platform:** ${data.os} (${data.arch})`,
      `- **Paths:** \`<USER_MUSIC_DIR>\` · \`<APP_DATA_DIR>\``,
      '',
      '## Database',
      `- **Size:** 17.58 MiB (${data.db.file_size_bytes} bytes)`,
      `- **Journal Mode:** ${data.db.journal_mode} (WAL active: ${data.db.wal_mode})`,
      '',
      '## Library Totals',
      `- **Artists:** ${data.library.artists}`,
      `- **Albums:** ${data.library.albums}`,
      `- **Tracks:** ${data.library.tracks}`,
      `- **Corrupted:** ${data.library.corrupted_count}`,
      `- **Suspect:** ${data.library.suspect_count}`,
      '',
      '## Soulseek',
      `- **Listen Port:** ${data.soulseek.port}`,
      `- **UPnP Mapped:** ${data.soulseek.upnp_ok}`,
      `- **Share Health:** ${data.soulseek.share_health_label}`,
      '',
      '## Enabled BYOK Providers (Names Only)',
      `- **Active:** ${activeByok.length > 0 ? activeByok.join(', ') : 'none'}`,
      '',
    ].join('\n');
    return sendJson(req, res, 200, { markdown, data });
  }

  if (path === '/api/v1/system/onboarding-detect' && req.method === 'GET') {
    return sendJson(req, res, 200, {
      detected_music_dir: LIBRARY_ROOT,
      detected_track_count: localTracks.length,
      track_count_capped: false,
      noctis_detected: true,
      soulseek_port_ok: true,
      upnp_ok: Boolean(settings.upnp_enabled),
    });
  }

  if (path === '/api/v1/system/backup/export' && req.method === 'POST') {
    const manifest = JSON.stringify(
      {
        schema_version: 1,
        crate_version: SHOWCASE_VERSION,
        exported_at: new Date().toISOString(),
        tables: ['config', 'genre_aliases', 'play_events'],
      },
      null,
      2,
    );
    const payload = Buffer.from(manifest, 'utf8');
    res.writeHead(200, {
      ...corsHeaders(req),
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="crate-backup-showcase.cratebak"',
      'Content-Length': String(payload.length),
    });
    return res.end(payload);
  }

  if (path === '/api/v1/system/backup/restore' && req.method === 'POST') {
    req.resume();
    return sendJson(req, res, 200, {
      ok: true,
      restored_tables: ['config', 'genre_aliases', 'play_events'],
      requires_restart: true,
    });
  }

  if (path === '/api/v1/system/pick-folder' && req.method === 'POST') {
    return sendJson(req, res, 200, { path: LIBRARY_ROOT });
  }

  if (path === '/api/v1/system/cleanup-staging' && req.method === 'POST') {
    return sendJson(req, res, 200, { removed_files: 0, freed_bytes: 0 });
  }

  if (path === '/api/v1/system/trash-stats' && req.method === 'GET') {
    return sendJson(req, res, 200, {
      file_count: trashMockState.file_count,
      total_bytes: trashMockState.total_bytes,
      legacy_file_count: trashMockState.legacy_file_count,
      legacy_total_bytes: trashMockState.legacy_total_bytes,
      retention_days: settings.trash_retention_days ?? 14,
    });
  }

  if (path === '/api/v1/system/empty-trash' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const includeLegacy = Boolean(body?.include_legacy);
    const removedFiles = trashMockState.file_count;
    const freedBytes = trashMockState.total_bytes;
    const legacyRemovedFiles = includeLegacy ? trashMockState.legacy_file_count : 0;
    const legacyFreedBytes = includeLegacy ? trashMockState.legacy_total_bytes : 0;
    trashMockState.file_count = 0;
    trashMockState.total_bytes = 0;
    if (includeLegacy) {
      trashMockState.legacy_file_count = 0;
      trashMockState.legacy_total_bytes = 0;
    }
    return sendJson(req, res, 200, {
      ok: true,
      removed_files: removedFiles,
      freed_bytes: freedBytes,
      legacy_removed_files: legacyRemovedFiles,
      legacy_freed_bytes: legacyFreedBytes,
      cleared_undo_rows: removedFiles > 0 || legacyRemovedFiles > 0 ? 1 : 0,
    });
  }

  // Fallback for minor UI helper endpoints
  if (path === '/api/v1/ui/zoom' || path === '/api/v1/ui/window/state') {
    return sendJson(req, res, 200, { applied_native: false, zoom: 1, maximized: false });
  }

  return sendJson(req, res, 404, { error: `Unmocked route: ${req.method} ${path}` });
});

// Minimal zero-dependency RFC 6455 WebSocket upgrade handler for /ws
server.on('upgrade', (req, socket) => {
  const url = req.url || '/';
  if (!url.startsWith('/ws')) {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');

  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  );

  // Respond gracefully to ping/close frames and ignore client messages
  socket.on('data', (chunk) => {
    const opcode = chunk[0] & 0x0f;
    if (opcode === 0x08) {
      socket.end(Buffer.from([0x88, 0x00]));
    } else if (opcode === 0x09) {
      socket.write(Buffer.from([0x8a, 0x00]));
    }
  });
  socket.on('error', () => {});
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[showcase-mock] Port ${PORT} is already in use. Close Crate or run with PORT=48129.`);
  } else {
    console.error('[showcase-mock] Server error:', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[showcase-mock] Listening on http://${HOST}:${PORT}`);
  console.log(`[showcase-mock] Dataset: ${localArtists.length} artists, ${localAlbums.length} albums, ${localTracks.length} tracks (library: ${LIBRARY_ROOT})`);
});
