/** Exact fallback command family from official Niubash v1.5.0
 * winuxcmd/usr/bin/activate-winuxcmd.sh (compiled inventory verifies that script).
 * argv0 dispatch is upstream's own activation contract; bash/sh keep their original Niubash shims.
 */
export declare const NIUBASH_FACES: readonly string[];
/** The multi-call binary every face dispatches to. */
export declare const NIUBASH_WINUXCMD = "winuxcmd/usr/bin/winuxcmd.exe";
/** Payload-relative path of one argv0 face. */
export declare const niubashFacePath: (face: string) => string;
