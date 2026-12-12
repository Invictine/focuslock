import { memo, useId } from "react";

// A local, scalable dusk scene. Keep the center of the sky clear for the clock.
export const Valley = memo(function Valley() {
  const id = useId().replaceAll(":", "");
  const paint = (name: string) => "url(#" + id + name + ")";
  return <svg className="valley" viewBox="0 0 900 480" preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <linearGradient id={id + "sky"} x2="0" y2="1">
        <stop stopColor="#151c37"/><stop offset=".47" stopColor="#29345f"/>
        <stop offset=".78" stopColor="#675e94"/><stop offset=".92" stopColor="#b589a3"/><stop offset="1" stopColor="#dea68a"/>
      </linearGradient>
      <linearGradient id={id + "lake"} x2="0" y2="1">
        <stop stopColor="#746d9c"/><stop offset="1" stopColor="#252e53"/>
      </linearGradient>
      <radialGradient id={id + "glow"}>
        <stop stopColor="#ffc7ae" stopOpacity=".74"/><stop offset="1" stopColor="#ffbbad" stopOpacity="0"/>
      </radialGradient>
      <linearGradient id={id + "mist"} x2="0" y2="1">
        <stop stopColor="#171d38" stopOpacity="0"/><stop offset="1" stopColor="#121931" stopOpacity=".72"/>
      </linearGradient>
      <path id={id + "fir"} d="M0 0l-3 14 2-1-5 12 3-1-6 14 4-2-6 13 5-2-7 14 12-3v8h2v-8l12 3-8-15 6 3-7-14 5 3-6-14 3 1-5-12 2 1Z"/>
    </defs>
    <path fill={paint("sky")} d="M0 0h900v480H0Z"/>
    <ellipse fill={paint("glow")} cx="690" cy="389" rx="350" ry="156"/>
    {Array.from({ length: 92 }, (_, i) => <circle key={i} cx={(i*349+13)%897} cy={(i*i*41+37*i+31)%258} r={i%7 === 0 ? 1.6 : .85} fill="#f4efff" opacity={.24+(i%6)*.09}/>)}
    <path fill="#fff2dc" d="M766 99a23 23 0 0 1-23-34 23 23 0 1 0 23 34Z"/>
    <path fill="#c1b2ce" opacity=".29" d="m0 231 51-5 43-1 30-5 106 2-38 4-70 2-23 3zm657 32 94-7 35 1 64-7 50 1v7l-85 1-54 5Z"/>
    <path fill="#65648f" d="m0 225 84 38 77-18 88 51 87 29 74 27 89-30 28-17 61 15 43-37 18 3 44-37 12-1 42-43 26 27 22 3 65 32 40-7v220H0Z"/>
    <path fill="#d5bfcd" opacity=".65" d="m649 286 44-37 12-1 42-43-14 31-10 3-21 27-8-4-21 20 5-11zm98-81 26 27 22 3 21 11-40-3-13-16-8 3Z"/>
    <path fill="#474e79" d="m0 166 75 43 28 5 28 25 47 15 44 43 73 36 58 10 72 29 168-31 63-24 61-25 43-7 47-37 41-9 52-33v274H0Z"/>
    <path fill="#384468" d="m0 240 56 27 65 14 38 25 62 18 27 19 58 14 48 13 249 16 131-40 67-38 44-6 55-34v212H0Z"/>
    <path fill={paint("lake")} d="M0 382h900v98H0Z"/>
    {Array.from({length:24}, (_,i) => <path key={i} d={"M"+(218+(i*193)%462)+" "+(385+i*4)+"h"+(13+i*19%110)} stroke="#b4a9ca" opacity=".33" strokeWidth="1.4"/>)}
    <path fill="#242f51" d="M0 281q90 26 162 70l135 27 82 9-112 8L0 411Zm900 11-89 35-49 31-91 14-72 23 301 7Z"/>
    <path fill="#171f39" d="m0 324 76 32 55 9 63 43 130 19-99 9 153 44H0Zm900-33-126 82-82 39-97 21 80 10-87 37h312Z"/>
    {[0,1].map(side => <g key={side} transform={side ? "translate(900 0) scale(-1 1)" : undefined} fill="#121a31">
      {Array.from({length:43},(_,i) => {
        const x = (i * 37) % 242;
        const scale = (1 - x / 290) * (.55 + (i * 31 % 19) / 13);
        return <use key={i} href={"#"+id+"fir"} transform={"translate("+x+" "+(367+x*.4-scale*58-side*13)+") scale("+scale+")"}/>;
      })}
      <path d="M0 343 72 375l119 61 152 44H0Z"/>
    </g>)}
    <path fill={paint("mist")} d="M0 365h900v115H0Z"/>
  </svg>;
});
