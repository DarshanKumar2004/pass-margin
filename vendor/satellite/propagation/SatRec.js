export var SatRecError;
(function (SatRecError) {
    SatRecError[SatRecError["None"] = 0] = "None";
    SatRecError[SatRecError["MeanEccentricityOutOfRange"] = 1] = "MeanEccentricityOutOfRange";
    SatRecError[SatRecError["MeanMotionBelowZero"] = 2] = "MeanMotionBelowZero";
    SatRecError[SatRecError["PerturbedEccentricityOutOfRange"] = 3] = "PerturbedEccentricityOutOfRange";
    SatRecError[SatRecError["SemiLatusRectumBelowZero"] = 4] = "SemiLatusRectumBelowZero";
    SatRecError[SatRecError["Decayed"] = 6] = "Decayed";
})(SatRecError || (SatRecError = {}));
