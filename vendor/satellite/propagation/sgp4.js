import { earthRadius, j2, j3oj2, pi, twoPi, vkmpersec, x2o3, xke, } from '../constants.js';
import { dpper } from './dpper.js';
import { dspace } from './dspace.js';
import { SatRecError } from './SatRec.js';
export function sgp4(satrec, tsince) {
    let coseo1;
    let sineo1;
    let cosip;
    let sinip;
    let cosisq;
    let delm;
    let delomg;
    let eo1;
    let argpm;
    let argpp;
    let su;
    let t3;
    let t4;
    let tc;
    let tem5;
    let temp;
    let tempa;
    let tempe;
    let templ;
    let inclm;
    let mm;
    let nm;
    let nodem;
    let xincp;
    let xlm;
    let mp;
    let nodep;
    const temp4 = 1.5e-12;
    satrec.t = tsince;
    satrec.error = SatRecError.None;
    const xmdf = satrec.mo + satrec.mdot * satrec.t;
    const argpdf = satrec.argpo + satrec.argpdot * satrec.t;
    const nodedf = satrec.nodeo + satrec.nodedot * satrec.t;
    argpm = argpdf;
    mm = xmdf;
    const t2 = satrec.t * satrec.t;
    nodem = nodedf + satrec.nodecf * t2;
    tempa = 1.0 - satrec.cc1 * satrec.t;
    tempe = satrec.bstar * satrec.cc4 * satrec.t;
    templ = satrec.t2cof * t2;
    if (satrec.isimp !== 1) {
        delomg = satrec.omgcof * satrec.t;
        const delmtemp = 1.0 + satrec.eta * Math.cos(xmdf);
        delm = satrec.xmcof * (delmtemp * delmtemp * delmtemp - satrec.delmo);
        temp = delomg + delm;
        mm = xmdf + temp;
        argpm = argpdf - temp;
        t3 = t2 * satrec.t;
        t4 = t3 * satrec.t;
        tempa = tempa - satrec.d2 * t2 - satrec.d3 * t3 - satrec.d4 * t4;
        tempe += satrec.bstar * satrec.cc5 * (Math.sin(mm) - satrec.sinmao);
        templ =
            templ + satrec.t3cof * t3 + t4 * (satrec.t4cof + satrec.t * satrec.t5cof);
    }
    satrec.tempa = tempa;
    nm = satrec.no;
    let em = satrec.ecco;
    inclm = satrec.inclo;
    if (satrec.method === 'd') {
        tc = satrec.t;
        const dspaceOptions = {
            irez: satrec.irez,
            d2201: satrec.d2201,
            d2211: satrec.d2211,
            d3210: satrec.d3210,
            d3222: satrec.d3222,
            d4410: satrec.d4410,
            d4422: satrec.d4422,
            d5220: satrec.d5220,
            d5232: satrec.d5232,
            d5421: satrec.d5421,
            d5433: satrec.d5433,
            dedt: satrec.dedt,
            del1: satrec.del1,
            del2: satrec.del2,
            del3: satrec.del3,
            didt: satrec.didt,
            dmdt: satrec.dmdt,
            dnodt: satrec.dnodt,
            domdt: satrec.domdt,
            argpo: satrec.argpo,
            argpdot: satrec.argpdot,
            t: satrec.t,
            tc,
            gsto: satrec.gsto,
            xfact: satrec.xfact,
            xlamo: satrec.xlamo,
            no: satrec.no,
            atime: satrec.atime,
            em,
            argpm,
            inclm,
            xli: satrec.xli,
            mm,
            xni: satrec.xni,
            nodem,
            nm,
        };
        const dspaceResult = dspace(dspaceOptions);
        ({ em, argpm, inclm, mm, nodem, nm } = dspaceResult);
        satrec.atime = dspaceResult.atime;
        satrec.xli = dspaceResult.xli;
        satrec.xni = dspaceResult.xni;
    }
    if (nm <= 0.0) {
        satrec.error = SatRecError.MeanMotionBelowZero;
        return null;
    }
    const am = (xke / nm) ** x2o3 * tempa * tempa;
    nm = xke / am ** 1.5;
    em -= tempe;
    if (em >= 1.0 || em < -0.001) {
        satrec.error = SatRecError.MeanEccentricityOutOfRange;
        return null;
    }
    if (em < 1.0e-6) {
        em = 1.0e-6;
    }
    mm += satrec.no * templ;
    xlm = mm + argpm + nodem;
    nodem %= twoPi;
    argpm %= twoPi;
    xlm %= twoPi;
    mm = (xlm - argpm - nodem) % twoPi;
    const meanElements = {
        am,
        em,
        im: inclm,
        Om: nodem,
        om: argpm,
        mm,
        nm,
    };
    const sinim = Math.sin(inclm);
    const cosim = Math.cos(inclm);
    let ep = em;
    xincp = inclm;
    argpp = argpm;
    nodep = nodem;
    mp = mm;
    sinip = sinim;
    cosip = cosim;
    if (satrec.method === 'd') {
        const dpperParameters = {
            inclo: satrec.inclo,
            init: 'n',
            ep,
            inclp: xincp,
            nodep,
            argpp,
            mp,
            opsmode: satrec.operationmode,
        };
        const dpperResult = dpper(satrec, dpperParameters);
        ({ ep, nodep, argpp, mp } = dpperResult);
        xincp = dpperResult.inclp;
        if (xincp < 0.0) {
            xincp = -xincp;
            nodep += pi;
            argpp -= pi;
        }
        if (ep < 0.0 || ep > 1.0) {
            satrec.error = SatRecError.PerturbedEccentricityOutOfRange;
            return null;
        }
    }
    if (satrec.method === 'd') {
        sinip = Math.sin(xincp);
        cosip = Math.cos(xincp);
        satrec.aycof = -0.5 * j3oj2 * sinip;
        if (Math.abs(cosip + 1.0) > 1.5e-12) {
            satrec.xlcof =
                (-0.25 * j3oj2 * sinip * (3.0 + 5.0 * cosip)) / (1.0 + cosip);
        }
        else {
            satrec.xlcof = (-0.25 * j3oj2 * sinip * (3.0 + 5.0 * cosip)) / temp4;
        }
    }
    const axnl = ep * Math.cos(argpp);
    temp = 1.0 / (am * (1.0 - ep * ep));
    const aynl = ep * Math.sin(argpp) + temp * satrec.aycof;
    const xl = mp + argpp + nodep + temp * satrec.xlcof * axnl;
    const u = (xl - nodep) % twoPi;
    eo1 = u;
    tem5 = 9999.9;
    let ktr = 1;
    while (Math.abs(tem5) >= 1.0e-12 && ktr <= 10) {
        sineo1 = Math.sin(eo1);
        coseo1 = Math.cos(eo1);
        tem5 = 1.0 - coseo1 * axnl - sineo1 * aynl;
        tem5 = (u - aynl * coseo1 + axnl * sineo1 - eo1) / tem5;
        if (Math.abs(tem5) >= 0.95) {
            if (tem5 > 0.0) {
                tem5 = 0.95;
            }
            else {
                tem5 = -0.95;
            }
        }
        eo1 += tem5;
        ktr += 1;
    }
    const ecose = axnl * coseo1 + aynl * sineo1;
    const esine = axnl * sineo1 - aynl * coseo1;
    const el2 = axnl * axnl + aynl * aynl;
    const pl = am * (1.0 - el2);
    if (pl < 0.0) {
        satrec.error = SatRecError.SemiLatusRectumBelowZero;
        return null;
    }
    const rl = am * (1.0 - ecose);
    const rdotl = (Math.sqrt(am) * esine) / rl;
    const rvdotl = Math.sqrt(pl) / rl;
    const betal = Math.sqrt(1.0 - el2);
    temp = esine / (1.0 + betal);
    const sinu = (am / rl) * (sineo1 - aynl - axnl * temp);
    const cosu = (am / rl) * (coseo1 - axnl + aynl * temp);
    su = Math.atan2(sinu, cosu);
    const sin2u = (cosu + cosu) * sinu;
    const cos2u = 1.0 - 2.0 * sinu * sinu;
    temp = 1.0 / pl;
    const temp1 = 0.5 * j2 * temp;
    const temp2 = temp1 * temp;
    if (satrec.method === 'd') {
        cosisq = cosip * cosip;
        satrec.con41 = 3.0 * cosisq - 1.0;
        satrec.x1mth2 = 1.0 - cosisq;
        satrec.x7thm1 = 7.0 * cosisq - 1.0;
    }
    const mrt = rl * (1.0 - 1.5 * temp2 * betal * satrec.con41) +
        0.5 * temp1 * satrec.x1mth2 * cos2u;
    if (mrt < 1.0) {
        satrec.error = SatRecError.Decayed;
        return null;
    }
    su -= 0.25 * temp2 * satrec.x7thm1 * sin2u;
    const xnode = nodep + 1.5 * temp2 * cosip * sin2u;
    const xinc = xincp + 1.5 * temp2 * cosip * sinip * cos2u;
    const mvt = rdotl - (nm * temp1 * satrec.x1mth2 * sin2u) / xke;
    const rvdot = rvdotl + (nm * temp1 * (satrec.x1mth2 * cos2u + 1.5 * satrec.con41)) / xke;
    const sinsu = Math.sin(su);
    const cossu = Math.cos(su);
    const snod = Math.sin(xnode);
    const cnod = Math.cos(xnode);
    const sini = Math.sin(xinc);
    const cosi = Math.cos(xinc);
    const xmx = -snod * cosi;
    const xmy = cnod * cosi;
    const ux = xmx * sinsu + cnod * cossu;
    const uy = xmy * sinsu + snod * cossu;
    const uz = sini * sinsu;
    const vx = xmx * cossu - cnod * sinsu;
    const vy = xmy * cossu - snod * sinsu;
    const vz = sini * cossu;
    const r = {
        x: mrt * ux * earthRadius,
        y: mrt * uy * earthRadius,
        z: mrt * uz * earthRadius,
    };
    const v = {
        x: (mvt * ux + rvdot * vx) * vkmpersec,
        y: (mvt * uy + rvdot * vy) * vkmpersec,
        z: (mvt * uz + rvdot * vz) * vkmpersec,
    };
    return {
        position: r,
        velocity: v,
        meanElements,
    };
}
